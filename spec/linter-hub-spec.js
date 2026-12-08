const main = require("../lib/main");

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
      properties: require("../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", false);
    main.activate();
  });

  afterEach(() => {
    main.deactivate();
  });

  it("hands a UI the handle when it registers, before anything is rendered", () => {
    main.consumeLinterUI(ui());
    expect(attached.length).toBe(1);
  });

  it("gives every UI the same frozen handle", () => {
    main.consumeLinterUI(ui());
    main.consumeLinterUI(ui({ name: "second" }));

    const [first, second] = attached;
    expect(first).toBe(second);
    // Frozen, so one UI cannot reshape what the next one is handed.
    expect(Object.isFrozen(first)).toBe(true);
    const original = first.getMessages;
    first.getMessages = null;
    expect(first.getMessages).toBe(original);
    expect(main.provideLinterHub()).toBe(first);
  });

  it("routes project views through replaceable UI services and retires detached edges", () => {
    const hub = main.provideLinterHub();
    expect(hub.canShowProjectView()).toBe(false);
    expect(hub.showProjectView()).toBe(false);
    const original = jasmine.createSpy("original project view");
    const alternative = jasmine.createSpy("alternative project view");
    const first = main.consumeLinterUI(ui({ name: "first-view", showProjectView: original }));
    const second = main.consumeLinterUI(
      ui({ name: "alternative-view", showProjectView: alternative }),
    );
    expect(hub.canShowProjectView()).toBe(true);
    expect(hub.showProjectView()).toBe(true);
    expect(original).toHaveBeenCalledTimes(1);
    expect(alternative).toHaveBeenCalledTimes(1);
    first.dispose();
    expect(hub.showProjectView()).toBe(true);
    expect(original).toHaveBeenCalledTimes(1);
    expect(alternative).toHaveBeenCalledTimes(2);
    second.dispose();
    expect(hub.canShowProjectView()).toBe(false);
    expect(hub.showProjectView()).toBe(false);
  });

  it("does not route retained hub actions into a later activation", () => {
    const previous = main.provideLinterHub();
    main.deactivate();
    main.activate();
    const current = main.provideLinterHub();
    const show = jasmine.createSpy("current view");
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
    expect(current).not.toBe(previous);
    expect(previous.canShowProjectView()).toBe(false);
    expect(previous.showProjectView()).toBe(false);
    expect(previous.nextMessage()).toBe(false);
    expect(previous.previousMessage()).toBe(false);
    expect(previous.clearMessages()).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(current.getMessages().length).toBe(1);
    current.clearMessages();
    expect(current.getMessages()).toEqual([]);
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
      expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
      hub.nextMessage();
      expect(editor.getCursorBufferPosition()).toEqual([1, 2]);
      hub.previousMessage();
      expect(editor.getCursorBufferPosition()).toEqual([0, 2]);
    } finally {
      editor.destroy();
    }
  });

  it("answers with the severity model rather than making a UI hardcode it", () => {
    main.consumeLinterUI(ui());
    const severities = attached[0].getSeverities();

    expect(severities.map((severity) => severity.name)).toEqual([
      "error",
      "warning",
      "info",
      "hint",
    ]);
    // Every field the two surfaces render.
    expect(severities[0]).toEqual(
      jasmine.objectContaining({ label: "Error", icon: "icon-stop", textClass: "text-error" }),
    );
  });

  it("answers about messages before anything has been published", () => {
    main.consumeLinterUI(ui());
    const hub = attached[0];

    expect(hub.getMessages()).toEqual([]);
    expect(hub.getCurrentMessages()).toEqual([]);
    expect(hub.getCursorEditor()).toBe(null);
  });

  it("counts omitted diagnostics by file and project without creating messages or markers for them", async () => {
    const editor = await lumine.workspace.open("omitted-diagnostics.js");
    editor.setText("first\nsecond\n");
    const file = editor.getPath();
    const render = jasmine.createSpy("render");
    const didChangeOmittedCount = jasmine.createSpy("didChangeOmittedCount");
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
      expect(hub.getCurrentOmittedCount()).toBe(400);
      expect(hub.getOmittedCount()).toBe(400);
      expect(hub.getMessages().length).toBe(2);
      expect(markerUpdates).toEqual([2]);
      render.calls.reset();
      didChangeOmittedCount.calls.reset();

      const other = `${file}.other`;
      delegate.setMessages(other, [], { omittedCount: 1000 });
      expect(hub.getCurrentOmittedCount()).toBe(400);
      expect(hub.getOmittedCount()).toBe(1400);
      expect(didChangeOmittedCount).toHaveBeenCalledTimes(1);
      expect(render).not.toHaveBeenCalled();
      expect(markerUpdates).toEqual([2]);

      lumine.config.set("linter.disabledProviders", ["bounded-server"]);
      expect(hub.getOmittedCount()).toBe(0);
      expect(hub.getCurrentOmittedCount()).toBe(0);
      expect(layer.getMarkerCount()).toBe(0);
      lumine.config.set("linter.disabledProviders", []);
      expect(hub.getOmittedCount()).toBe(1400);
      expect(layer.getMarkerCount()).toBe(2);

      delegate.deleteFilePath(other);
      expect(hub.getOmittedCount()).toBe(400);
      delegate.dispose();
      expect(hub.getOmittedCount()).toBe(0);
      expect(hub.getCurrentOmittedCount()).toBe(0);
      expect(layer.getMarkerCount()).toBe(0);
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
    expect(hub.getOmittedCount()).toBe(40);
    controller.abort();
    expect(await pending).toBeFalse();
    expect(hub.getOmittedCount()).toBe(40);

    expect(await delegate.setMessagesAsync(file, [], { omittedCount: 90 })).toBeTrue();
    expect(hub.getOmittedCount()).toBe(90);
    delegate.setMessages(file, []);
    expect(hub.getOmittedCount()).toBe(0);

    const superseded = delegate.setMessagesAsync(file, [], { omittedCount: 70 });
    delegate.setMessages(file, [], { omittedCount: 10 });
    expect(await superseded).toBeFalse();
    expect(hub.getOmittedCount()).toBe(10);
    hub.clearMessages();
    expect(hub.getOmittedCount()).toBe(0);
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

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[seen.length - 1]).toBe(second);
    expect(seen).toContain(first);
    first.destroy();
    second.destroy();
  });

  // Everything but `name` is optional, and the hub calls each member only if
  // the UI has one.
  it("takes a UI that implements nothing but its name", () => {
    expect(() => main.consumeLinterUI({ name: "silent" })).not.toThrow();
  });

  it("returns a disposable even for a UI it rejects", () => {
    spyOn(lumine.notifications, "addWarning");
    const disposable = main.consumeLinterUI({ render: "not a function" });

    expect(typeof disposable.dispose).toBe("function");
    expect(() => disposable.dispose()).not.toThrow();
    expect(lumine.notifications.addWarning).toHaveBeenCalled();
  });

  it("disposes a UI when its registration is disposed", () => {
    let disposed = false;
    const disposable = main.consumeLinterUI(ui({ dispose: () => (disposed = true) }));

    disposable.dispose();

    expect(disposed).toBe(true);
  });
});
