const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const main = require("../../lib/main");

// The handle is the whole of what a UI can ask the hub. Its members exist
// because a message change cannot answer them: which messages belong to the
// item on screen, where one is, what the severity tiers are.
describe("the linter.ui handle", () => {
  let attached;

  const ui = (overrides = {}) => ({
    name: "spec-ui",
    attach: (handle) => attached.push(handle),
    ...overrides,
  });

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    attached = [];
    // main.js is the package's main module, so it is activated the way package
    // load would rather than reached into.
    lumine.config.setSchema("linter", {
      type: "object",
      properties: require("../../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", false);
    main.activate();
  });

  afterEach(() => {
    main.deactivate();
  });

  it("hands a UI the handle when it registers, before anything is rendered", () => {
    main.consumeLinterUI(ui());
    assert.equal(attached.length, 1);
  });

  it("gives every UI the same frozen handle", () => {
    main.consumeLinterUI(ui());
    main.consumeLinterUI(ui({ name: "second" }));

    const [first, second] = attached;
    assert.equal(first, second);
    // Frozen, so one UI cannot reshape what the next one is handed.
    assert.equal(Object.isFrozen(first), true);
    const original = first.getMessages;
    first.getMessages = null;
    assert.equal(first.getMessages, original);
    assert.equal(main.provideLinterHub(), first);
  });

  it("routes project views through replaceable UI services and retires detached edges", () => {
    const hub = main.provideLinterHub();
    assert.equal(hub.canShowProjectView(), false);
    assert.equal(hub.showProjectView(), false);
    const original = mock.fn();
    const alternative = mock.fn();
    const first = main.consumeLinterUI(ui({ name: "first-view", showProjectView: original }));
    const second = main.consumeLinterUI(
      ui({ name: "alternative-view", showProjectView: alternative }),
    );
    assert.equal(hub.canShowProjectView(), true);
    assert.equal(hub.showProjectView(), true);
    assert.equal(original.mock.callCount(), 1);
    assert.equal(alternative.mock.callCount(), 1);
    first.dispose();
    assert.equal(hub.showProjectView(), true);
    assert.equal(original.mock.callCount(), 1);
    assert.equal(alternative.mock.callCount(), 2);
    second.dispose();
    assert.equal(hub.canShowProjectView(), false);
    assert.equal(hub.showProjectView(), false);
  });

  it("does not route retained hub actions into a later activation", () => {
    const previous = main.provideLinterHub();
    main.deactivate();
    main.activate();
    const current = main.provideLinterHub();
    const show = mock.fn();
    main.consumeLinterUI(ui({ showProjectView: show }));
    const delegate = main.provideLinterRegistry()({ name: "current messages" });
    delegate.setMessages("/current.js", [
      {
        severity: "error",
        excerpt: "Current generation",
        location: {
          file: "/current.js",
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      },
    ]);
    assert.notEqual(current, previous);
    assert.equal(previous.canShowProjectView(), false);
    assert.equal(previous.showProjectView(), false);
    assert.equal(previous.nextMessage(), false);
    assert.equal(previous.previousMessage(), false);
    assert.equal(previous.clearMessages(), false);
    assert.equal(show.mock.callCount(), 0);
    assert.equal(current.getMessages().length, 1);
    current.clearMessages();
    assert.deepEqual(current.getMessages(), []);
  });

  it("navigates the active document through the hub without a UI package command", async () => {
    const editor = await lumine.workspace.open("hub-navigation.js");
    editor.setText("first diagnostic\nsecond diagnostic\n");
    try {
      const delegate = main.provideLinterRegistry()({ name: "navigation" });
      delegate.setMessages(
        editor.getPath(),
        [0, 1].map((row) => ({
          severity: "warning",
          excerpt: "Navigate here",
          location: {
            file: editor.getPath(),
            position: [
              [row, 2],
              [row, 3],
            ],
          },
        })),
      );
      const hub = main.provideLinterHub();
      editor.setCursorBufferPosition([0, 0]);
      hub.nextMessage();
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 2]);
      hub.nextMessage();
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [1, 2]);
      hub.previousMessage();
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 2]);
    } finally {
      editor.destroy();
    }
  });

  it("answers with the severity model rather than making a UI hardcode it", () => {
    main.consumeLinterUI(ui());
    const severities = attached[0].getSeverities();

    assert.deepEqual(
      severities.map((severity) => severity.name),
      ["error", "warning", "info", "hint"],
    );
    // Every field the two surfaces render.
    assert.partialDeepStrictEqual(severities[0], {
      label: "Error",
      icon: "icon-stop",
      textClass: "text-error",
    });
  });

  it("answers about messages before anything has been published", () => {
    main.consumeLinterUI(ui());
    const hub = attached[0];

    assert.deepEqual(hub.getMessages(), []);
    assert.deepEqual(hub.getCurrentMessages(), []);
    assert.equal(hub.getCursorEditor(), null);
  });

  it("counts omitted diagnostics by file and project without creating messages or markers for them", async () => {
    const editor = await lumine.workspace.open("omitted-diagnostics.js");
    editor.setText("first\nsecond\n");
    const file = editor.getPath();
    const render = mock.fn();
    const didChangeOmittedCount = mock.fn();
    main.consumeLinterUI(ui({ render, didChangeOmittedCount }));
    const hub = main.provideLinterHub();
    const delegate = main.provideLinterRegistry()({ name: "bounded-server" });
    const layer = editor.getBuffer().linterUI.severityLayers.error;
    const markerUpdates = [];
    const onMarkers = layer.onDidUpdate(() => markerUpdates.push(layer.getMarkerCount()));
    try {
      delegate.setMessages(
        file,
        [0, 1].map((row) => ({
          severity: "error",
          excerpt: `Retained ${row}`,
          location: {
            file,
            position: [
              [row, 0],
              [row, 1],
            ],
          },
        })),
        { omittedCount: 400 },
      );
      assert.equal(hub.getCurrentOmittedCount(), 400);
      assert.equal(hub.getOmittedCount(), 400);
      assert.equal(hub.getMessages().length, 2);
      assert.deepEqual(markerUpdates, [2]);
      render.mock.resetCalls();
      didChangeOmittedCount.mock.resetCalls();

      const other = `${file}.other`;
      delegate.setMessages(other, [], { omittedCount: 1000 });
      assert.equal(hub.getCurrentOmittedCount(), 400);
      assert.equal(hub.getOmittedCount(), 1400);
      assert.equal(didChangeOmittedCount.mock.callCount(), 1);
      assert.equal(render.mock.callCount(), 0);
      assert.deepEqual(markerUpdates, [2]);

      lumine.config.set("linter.disabledProviders", ["bounded-server"]);
      assert.equal(hub.getOmittedCount(), 0);
      assert.equal(hub.getCurrentOmittedCount(), 0);
      assert.equal(layer.getMarkerCount(), 0);
      lumine.config.set("linter.disabledProviders", []);
      assert.equal(hub.getOmittedCount(), 1400);
      assert.equal(layer.getMarkerCount(), 2);

      delegate.deleteFilePath(other);
      assert.equal(hub.getOmittedCount(), 400);
      delegate.dispose();
      assert.equal(hub.getOmittedCount(), 0);
      assert.equal(hub.getCurrentOmittedCount(), 0);
      assert.equal(layer.getMarkerCount(), 0);
    } finally {
      onMarkers.dispose();
      editor.destroy();
    }
  });

  it("commits async omission counts atomically and retires them on clear", async () => {
    const hub = main.provideLinterHub();
    const delegate = main.provideLinterRegistry()({ name: "async-bounded-server" });
    const file = "/async-omitted.js";

    delegate.setMessages(file, [], { omittedCount: 40 });
    const controller = new AbortController();
    const pending = delegate.setMessagesAsync(file, [], {
      signal: controller.signal,
      omittedCount: 90,
    });
    assert.equal(hub.getOmittedCount(), 40);
    controller.abort();
    assert.equal(await pending, false);
    assert.equal(hub.getOmittedCount(), 40);

    assert.equal(await delegate.setMessagesAsync(file, [], { omittedCount: 90 }), true);
    assert.equal(hub.getOmittedCount(), 90);
    delegate.setMessages(file, []);
    assert.equal(hub.getOmittedCount(), 0);

    const superseded = delegate.setMessagesAsync(file, [], { omittedCount: 70 });
    delegate.setMessages(file, [], { omittedCount: 10 });
    assert.equal(await superseded, false);
    assert.equal(hub.getOmittedCount(), 10);
    hub.clearMessages();
    assert.equal(hub.getOmittedCount(), 0);
  });

  // A UI cannot watch the workspace for this itself. The hub answers
  // `getCursorEditor` and `getCurrentMessages` from state it updates on the very
  // same event, so a UI subscribing to it separately races the hub — and loses,
  // whenever it registered first. It reads the previous item every time.
  it("tells a UI the active item changed, once its own state has caught up", async () => {
    const seen = [];
    let hub = null;
    main.consumeLinterUI(
      ui({
        attach: (handle) => (hub = handle),
        didChangeActiveItem: () => seen.push(hub.getCursorEditor()),
      }),
    );

    const first = await lumine.workspace.open("first.js");
    const second = await lumine.workspace.open("second.js");

    assert.ok(seen.length > 0);
    assert.equal(seen[seen.length - 1], second);
    assert.ok(seen.includes(first));
    first.destroy();
    second.destroy();
  });

  // Everything but `name` is optional, and the hub calls each member only if
  // the UI has one.
  it("takes a UI that implements nothing but its name", () => {
    assert.doesNotThrow(() => main.consumeLinterUI({ name: "silent" }));
  });

  it("returns a disposable even for a UI it rejects", () => {
    mock.method(lumine.notifications, "addWarning", () => {});
    const disposable = main.consumeLinterUI({ render: "not a function" });

    assert.equal(typeof disposable.dispose, "function");
    assert.doesNotThrow(() => disposable.dispose());
    assert.notEqual(lumine.notifications.addWarning.mock.callCount(), 0);
  });

  it("disposes a UI when its registration is disposed", () => {
    let disposed = false;
    const disposable = main.consumeLinterUI(ui({ dispose: () => (disposed = true) }));

    disposable.dispose();

    assert.equal(disposed, true);
  });
});
