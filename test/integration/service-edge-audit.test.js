const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
describe("Linter service edge ownership", () => {
  let main, editor, leases, delegates, item;
  const message = () => ({
    severity: "warning",
    excerpt: "Controlled diagnostic",
    location: {
      file: path.join(specDirectory, "controlled-unopened.txt"),
      position: [
        [0, 0],
        [0, 1],
      ],
    },
  });
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    await lumine.packages.deactivatePackage("linter");
    await lumine.packages.loadPackage("linter");
    lumine.config.set("linter.lintOnOpen", false);
    lumine.config.set("linter.lintOnChange", false);
    main = (await lumine.packages.activatePackage("linter")).mainModule;
    editor = await lumine.workspace.open();
    editor.setText("controlled");
    leases = [];
    delegates = [];
    item = null;
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    for (const delegate of delegates) delegate.dispose();
    if (item) await lumine.workspace.paneForItem(item)?.destroyItem(item, { force: true });
    await lumine.packages.deactivatePackage("linter");
    editor.destroy();
    lumine.config.unset("linter.lintOnOpen");
    lumine.config.unset("linter.lintOnChange");
  });
  function provide(name, value) {
    const lease = lumine.packages.serviceHub.provide(name, "1.0.0", value);
    leases.push(lease);
    return lease;
  }
  function classic(name) {
    return {
      name,
      scope: "file",
      grammarScopes: ["*"],
      lintsOnChange: false,
      lint: mock.fn(
        (
          (value) => async () =>
            value
        )([]),
      ),
    };
  }
  function publish() {
    const delegate = main.provideLinterRegistry()({ name: "controlled indie" });
    delegates.push(delegate);
    delegate.setAllMessages([message()]);
  }
  it("uses the inspected editor and releases each hover provider edge independently", async () => {
    const hoverWasActive = lumine.packages.isPackageActive("hover");
    if (hoverWasActive) await lumine.packages.deactivatePackage("hover");
    const otherEditor = editor.copy();
    try {
      const pane = lumine.workspace.paneForItem(editor);
      pane.addItem(otherEditor);
      pane.activateItem(editor);
      const delegate = main.provideLinterRegistry()({ name: "navigation" });
      delegates.push(delegate);
      delegate.setAllMessages([
        {
          severity: "warning",
          excerpt: "Navigate here",
          location: {
            buffer: editor.getBuffer(),
            position: [
              [0, 2],
              [0, 3],
            ],
          },
        },
      ]);
      const dispatch = (name) => lumine.commands.dispatch(lumine.workspace.getElement(), name);
      const firstToggle = mock.fn();
      const nextToggle = mock.fn();
      const first = provide("hover", { toggle: firstToggle, toggleSignatureHelp() {} });
      mock.method(editor, "scrollToZone", () => pane.activateItem(otherEditor));
      editor.setCursorBufferPosition([0, 0]);

      await dispatch("linter:next");
      assert.equal(main.provideLinterHub().getCursorEditor(), otherEditor);
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [0, 2]);
      assert.deepEqual(
        firstToggle.mock.calls.map((call) => call.arguments),
        [[editor]],
      );

      const replacement = provide("hover", { toggle: nextToggle, toggleSignatureHelp() {} });
      otherEditor.setCursorBufferPosition([0, 0]);
      await dispatch("linter:next");
      assert.deepEqual(
        nextToggle.mock.calls.map((call) => call.arguments),
        [[otherEditor]],
      );
      assert.equal(firstToggle.mock.callCount(), 1);

      replacement.dispose();
      await dispatch("linter:inspect");
      assert.deepEqual(firstToggle.mock.calls.at(-1).arguments, [otherEditor]);

      first.dispose();
      otherEditor.setCursorBufferPosition([0, 0]);
      await dispatch("linter:next");
      assert.deepEqual(otherEditor.getCursorBufferPosition().toArray(), [0, 2]);
      assert.equal(firstToggle.mock.callCount(), 2);
      assert.equal(nextToggle.mock.callCount(), 1);
    } finally {
      otherEditor.destroy();
      if (hoverWasActive) await lumine.packages.activatePackage("hover");
    }
  });
  it("keeps a shared classic linter active until the final real hub edge retires", async () => {
    const provider = classic("shared classic");
    const first = provide("linter.provider", provider),
      second = provide("linter.provider", provider);
    first.dispose();
    const outcome = await main.provideLinterLint().lintEditor(editor);
    assert.equal(provider.lint.mock.callCount(), 1);
    assert.deepEqual(
      outcome.providers.map((entry) => entry.name),
      ["shared classic"],
    );
    second.dispose();
    provider.lint.mock.resetCalls();
    await main.provideLinterLint().lintEditor(editor);
    assert.equal(provider.lint.mock.callCount(), 0);
  });
  it("releases only the original members when a provided linter array later changes", async () => {
    const a = classic("original array member"),
      b = classic("other edge member"),
      payload = [a];
    const first = provide("linter.provider", payload);
    provide("linter.provider", b);
    payload.push(b);
    first.dispose();
    await main.provideLinterLint().lintEditor(editor);
    assert.equal(a.lint.mock.callCount(), 0);
    assert.equal(b.lint.mock.callCount(), 1);
  });
  it("shares one UI attachment and keeps it until the last payload edge retires", () => {
    const ui = {
      name: "shared UI",
      attach: mock.fn(),
      render: mock.fn(),
      dispose: mock.fn(),
    };
    const first = provide("linter.ui", ui),
      second = provide("linter.ui", ui);
    assert.equal(ui.attach.mock.callCount(), 1);
    first.dispose();
    assert.equal(ui.dispose.mock.callCount(), 0);
    publish();
    assert.equal(ui.render.mock.callCount(), 1);
    second.dispose();
    assert.equal(ui.dispose.mock.callCount(), 1);
  });
  it("delivers a message change to other UIs when one UI throws", () => {
    provide("linter.ui", {
      name: "broken UI",
      render() {
        throw new Error("Controlled UI error");
      },
    });
    const render = mock.fn();
    provide("linter.ui", { name: "healthy UI", render });
    const log = mock.method(console, "error", () => {});
    try {
      publish();
    } catch {
      /* Original source can propagate the controlled UI failure. */
    }
    assert.equal(render.mock.callCount(), 1);
    assert.notEqual(log.mock.callCount(), 0);
  });
  it("keeps a shared adapter in the real active pane until its final edge retires", () => {
    let hub;
    provide("linter.ui", {
      name: "adapter observer",
      attach(value) {
        hub = value;
      },
    });
    item = {
      element: document.createElement("div"),
      getTitle: () => "Controlled adapter item",
      canCopy: () => false,
    };
    const adapter = {
      handlesItem: (candidate) => candidate === item,
      getTextEditorForItem: () => editor,
      getMessagesForItem: () => [{ excerpt: "Owned adapter" }],
    };
    const first = provide("linter.adapter", adapter),
      second = provide("linter.adapter", adapter);
    const pane = lumine.workspace.getActivePane();
    pane.addItem(item);
    pane.activateItem(item);
    assert.deepEqual(
      hub.getCurrentMessages().map((message) => message.excerpt),
      ["Owned adapter"],
    );
    first.dispose();
    assert.deepEqual(
      hub.getCurrentMessages().map((message) => message.excerpt),
      ["Owned adapter"],
    );
    second.dispose();
    assert.deepEqual(hub.getCurrentMessages(), []);
  });
  it("ignores an attach return value while retaining the documented UI registration", () => {
    const render = mock.fn();
    provide("linter.ui", { name: "false attach UI", attach: () => false, render });
    publish();
    assert.equal(render.mock.callCount(), 1);
  });
  it("keeps the outer shared UI lease when a nested lease ends during attach", () => {
    let nested = false;
    const ui = {
      name: "nested UI",
      render: mock.fn(),
      dispose: mock.fn(),
      attach: mock.fn(() => {
        if (!nested) {
          nested = true;
          main.consumeLinterUI(ui).dispose();
        }
      }),
    };
    const outer = main.consumeLinterUI(ui);
    leases.push(outer);
    assert.equal(ui.attach.mock.callCount(), 1);
    assert.equal(ui.dispose.mock.callCount(), 0);
    publish();
    assert.equal(ui.render.mock.callCount(), 1);
    outer.dispose();
    assert.equal(ui.dispose.mock.callCount(), 1);
  });
  it("does not invoke a callback returned after a documented UI getter retires its owner", () => {
    let armed = false;
    const render = mock.fn();
    const ui = {
      name: "getter retirement UI",
      get render() {
        if (armed) main.deactivate();
        return render;
      },
    };
    provide("linter.ui", ui);
    armed = true;
    publish();
    assert.equal(render.mock.callCount(), 0);
  });
  it("releases native UI resources allocated before attach finishes retiring the package", () => {
    const resources = new (require("lumine").CompositeDisposable)();
    const ui = {
      name: "staged attach UI",
      attach() {
        main.deactivate();
        resources.add(editor.onDidChangeGrammar(() => {}));
      },
      dispose: mock.fn(() => resources.dispose()),
    };
    const lease = main.consumeLinterUI(ui);
    leases.push(lease);
    assert.equal(resources.disposed, true);
    assert.equal(ui.dispose.mock.callCount(), 1);
    assert.equal(editor.isDestroyed(), false);
  });
  it("does not invoke an attach returned by a getter that retires the current package", () => {
    let reads = 0;
    const attach = mock.fn();
    provide("linter.ui", {
      name: "attach getter retirement UI",
      get attach() {
        if (++reads === 3) main.deactivate();
        return attach;
      },
    });
    assert.equal(reads, 3);
    assert.equal(attach.mock.callCount(), 0);
  });
});
