const { describe, beforeEach, it, mock, afterEach } = require("node:test");
const assert = require("node:assert/strict");
let Main;
let EditorRegistry;

// Only pane items are linted on their own. A package builds editors of its own
// to render a diff, a patch preview or a dock's input field with, and none of
// those is a document; one that is — a commit box, a notebook's source editor —
// is registered by its owner through the `linter.editors` service. These specs
// pin both halves of that contract.
describe("lib/editor-registry discovery", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    EditorRegistry = require("../../lib/editor-registry");
  });

  it("observes pane items, not the editors packages register with lumine.textEditors", async () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    registry.activate();
    const embedded = lumine.workspace.buildTextEditor();
    const registration = lumine.textEditors.add(embedded, { role: "viewer" });
    const paneEditor = await lumine.workspace.open();

    assert.equal(registry.get(embedded), undefined);
    assert.notEqual(registry.get(paneEditor), undefined);

    registration.dispose();
    embedded.destroy();
    paneEditor.destroy();
    registry.dispose();
  });

  it("restores an owned embedded editor after disabling and enabling its buffer", () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    const embedded = lumine.workspace.buildTextEditor();
    try {
      registry.createFromTextEditor(embedded);
      registry.disableTextEditorBuffer(embedded);
      assert.equal(registry.get(embedded), undefined);
      registry.enableTextEditorBuffer(embedded);
      assert.notEqual(registry.get(embedded), undefined);
    } finally {
      embedded.destroy();
      registry.dispose();
    }
  });

  it("looks up, pauses and releases only views of the requested buffer", () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    const unrelated = lumine.workspace.buildTextEditor();
    const first = lumine.workspace.buildTextEditor();
    const buffer = first.getBuffer();
    const second = lumine.workspace.buildTextEditor({ buffer });
    try {
      registry.registerEditor(unrelated);
      const paths = mock.method(buffer, "onDidChangePath");
      const firstLease = registry.registerEditor(first);
      const secondLease = registry.registerEditor(second);
      assert.equal(paths.mock.callCount(), 1);
      const pathLease = paths.mock.calls[0].result;
      const read = mock.method(unrelated, "getBuffer");
      assert.equal(registry.getEditorForBuffer(buffer), first);
      assert.equal(registry.hasSibling(registry.get(first)), true);
      registry.disableTextEditorBuffer(second);
      assert.equal(registry.getEditorForBuffer(buffer), undefined);
      assert.notEqual(registry.get(unrelated), undefined);
      registry.enableTextEditorBuffer(first);
      const siblings = [];
      for (const editor of [first, second]) {
        const linter = registry.get(editor);
        linter.onDidDestroy(() => siblings.push(registry.hasSibling(linter)));
      }
      firstLease.dispose();
      assert.equal(registry.getEditorForBuffer(buffer), second);
      assert.equal(pathLease.disposed, false);
      secondLease.dispose();
      assert.equal(registry.getEditorForBuffer(buffer), undefined);
      assert.equal(pathLease.disposed, true);
      assert.deepEqual(siblings, [true, false]);
      assert.equal(read.mock.callCount(), 0);
    } finally {
      registry.dispose();
      first.destroy();
      second.destroy();
      unrelated.destroy();
    }
  });

  for (const during of ["disable", "destroy"]) {
    it(`keeps both views active after re-enabling during ${during} notification`, () => {
      lumine.config.set("linter.lintOnOpen", false);
      const registry = new EditorRegistry();
      const first = lumine.workspace.buildTextEditor();
      const second = lumine.workspace.buildTextEditor({ buffer: first.getBuffer() });
      try {
        registry.registerEditor(first);
        registry.registerEditor(second);
        const resume = () => registry.enableTextEditorBuffer(first);
        if (during === "disable") registry.onDidDisableBuffer(resume);
        else registry.get(first).onDidDestroy(resume);
        registry.disableTextEditorBuffer(first);
        assert.equal(registry.isTextEditorDisabled(first), false);
        assert.notEqual(registry.get(first), undefined);
        assert.notEqual(registry.get(second), undefined);
      } finally {
        registry.dispose();
        first.destroy();
        second.destroy();
      }
    });
  }

  it("releases the workspace observer if initial discovery retires the registry", async () => {
    const editor = await lumine.workspace.open();
    const registry = new EditorRegistry();
    const observe = mock.method(lumine.workspace, "observeTextEditors");
    try {
      registry.observe(() => registry.dispose());
      registry.activate();
      assert.equal(observe.mock.calls[0].result.disposed, true);
      assert.equal(registry.get(editor), undefined);
    } finally {
      registry.dispose();
      editor.destroy();
    }
  });

  it("keeps a single buffer subscription when the debounce interval changes", () => {
    const registry = new EditorRegistry();
    const editor = lumine.workspace.buildTextEditor();
    const observe = mock.method(editor.getBuffer(), "onDidChange");
    const setting = "linter.lintOnChangeInterval";
    const original = lumine.config.get(setting);
    try {
      registry.registerEditor(editor);
      lumine.config.set(setting, 451);
      lumine.config.set(setting, 452);
      assert.equal(observe.mock.callCount(), 1);
    } finally {
      registry.dispose();
      editor.destroy();
      if (original === undefined) lumine.config.unset(setting);
      else lumine.config.set(setting, original);
    }
  });

  it("keeps each explicit lease through pause and releases only its own resumed context", () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    const embedded = lumine.workspace.buildTextEditor();
    const first = registry.registerEditor(embedded);
    const second = registry.registerEditor(embedded);
    try {
      const beforePause = registry.get(embedded);
      registry.disableTextEditorBuffer(embedded);
      assert.equal(registry.get(embedded), undefined);
      first.dispose();
      registry.enableTextEditorBuffer(embedded);
      assert.notEqual(registry.get(embedded), undefined);
      assert.notEqual(registry.get(embedded), beforePause);
      second.dispose();
      assert.equal(registry.get(embedded), undefined);
    } finally {
      first.dispose();
      second.dispose();
      embedded.destroy();
      registry.dispose();
    }
  });

  it("remembers an explicit lease acquired while its buffer is paused", () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    const embedded = lumine.workspace.buildTextEditor();
    registry.disableTextEditorBuffer(embedded);
    const registration = registry.registerEditor(embedded);
    try {
      assert.equal(registry.get(embedded), undefined);
      registry.enableTextEditorBuffer(embedded);
      assert.notEqual(registry.get(embedded), undefined);
      registration.dispose();
      assert.equal(registry.get(embedded), undefined);
    } finally {
      registration.dispose();
      embedded.destroy();
      registry.dispose();
    }
  });

  it("retires shared ownership once when the editor itself is destroyed", () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    const embedded = lumine.workspace.buildTextEditor();
    const destroyed = [];
    registry.observe((linter) => linter.onDidDestroy(() => destroyed.push(linter)));
    const first = registry.registerEditor(embedded);
    const second = registry.registerEditor(embedded);
    registry.createFromTextEditor(embedded);
    embedded.destroy();
    assert.equal(registry.get(embedded), undefined);
    assert.equal(destroyed.length, 1);
    assert.doesNotThrow(() => first.dispose());
    assert.doesNotThrow(() => second.dispose());
    assert.doesNotThrow(() => registry.dispose());
    assert.equal(destroyed.length, 1);
  });

  it("keeps retired service edges inert after the registry is disposed", () => {
    lumine.config.set("linter.lintOnOpen", false);
    const registry = new EditorRegistry();
    const embedded = lumine.workspace.buildTextEditor();
    const registration = registry.registerEditor(embedded);
    registry.dispose();
    assert.equal(registry.get(embedded), undefined);
    assert.doesNotThrow(() => registration.dispose());
    assert.doesNotThrow(() => registry.registerEditor(embedded).dispose());
    assert.equal(registry.get(embedded), undefined);
    embedded.destroy();
  });
});

describe("the linter.editors service", () => {
  let lintedEditors;
  let renders;
  let editor;

  const provider = {
    name: "spec-provider",
    scope: "file",
    lintsOnChange: false,
    grammarScopes: ["*"],
    lint(target) {
      lintedEditors.push(target);
      return [
        {
          severity: "hint",
          excerpt: "registered",
          location: {
            buffer: target.getBuffer(),
            position: [
              [0, 0],
              [0, 1],
            ],
          },
        },
      ];
    },
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    // The service is exercised through the real package entry, so register the
    // schema the way package load would: the registries read its defaults.
    lumine.config.setSchema("linter", {
      type: "object",
      properties: require("../../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", true);
    lintedEditors = [];
    renders = [];
    Main = require("../../lib/main");
    Main.activate();
  });

  afterEach(() => {
    if (editor && !editor.isDestroyed()) {
      editor.destroy();
    }
    editor = null;
    Main.deactivate();
  });

  it("lints a registered editor and retracts its messages when the registration goes", async () => {
    Main.consumeLinterUI({
      name: "spec-ui",
      render: (difference) => renders.push(difference),
      didBeginLinting() {},
      didFinishLinting() {},
      dispose() {},
    });
    const consumed = Main.consumeLinter(provider);
    const register = Main.provideLinterEditors();
    editor = lumine.workspace.buildTextEditor();
    editor.setText("word\n");
    const buffer = editor.getBuffer();

    const registration = register(editor);
    await conditionPromise(() => lintedEditors.includes(editor));
    await conditionPromise(() =>
      renders.some((difference) => difference.added.some((m) => m.location.buffer === buffer)),
    );

    registration.dispose();
    assert.equal(
      renders.some((difference) => difference.removed.some((m) => m.location.buffer === buffer)),
      true,
    );

    // A second dispose is allowed — the editor's own destruction and the
    // registration's teardown can both reach the same EditorLinter.
    registration.dispose();
    consumed.dispose();
  });

  it("hands back an inert disposable for an editor that is already gone", () => {
    const register = Main.provideLinterEditors();
    const gone = lumine.workspace.buildTextEditor();
    gone.destroy();

    const registration = register(gone);

    assert.doesNotThrow(() => registration.dispose());
    assert.deepEqual(lintedEditors, []);
  });

  it("keeps a detached editor registered while a second service edge still owns it", async () => {
    let hub;
    const ui = Main.consumeLinterUI({ name: "lease-spec-ui", attach: (value) => (hub = value) });
    const consumed = Main.consumeLinter(provider);
    const register = Main.provideLinterEditors();
    editor = lumine.workspace.buildTextEditor();
    editor.setText("word\n");
    const first = register(editor);
    const second = register(editor);
    try {
      await Main.provideLinterLint().lintEditor(editor);
      assert.deepEqual(
        hub.getMessages().map((entry) => entry.excerpt),
        ["registered"],
      );
      first.dispose();
      assert.deepEqual(
        hub.getMessages().map((entry) => entry.excerpt),
        ["registered"],
      );
      second.dispose();
      assert.deepEqual(hub.getMessages(), []);
    } finally {
      first.dispose();
      second.dispose();
      consumed.dispose();
      ui.dispose();
    }
  });

  it("keeps a pane editor's automatic registration after its explicit edge is disposed", async () => {
    await lumine.packages.activatePackage("language-javascript");
    let hub;
    const ui = Main.consumeLinterUI({
      name: "pane-lease-spec-ui",
      attach: (value) => (hub = value),
    });
    const consumed = Main.consumeLinter(provider);
    editor = await lumine.workspace.open();
    editor.setText("word\n");
    await Main.provideLinterLint().lintEditor(editor);
    const explicit = Main.provideLinterEditors()(editor);
    try {
      explicit.dispose();
      assert.deepEqual(
        hub.getMessages().map((entry) => entry.excerpt),
        ["registered"],
      );
      const before = lintedEditors.length;
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      await editor.whenGrammarSettled();
      await flushMicrotasks();
      assert.ok(lintedEditors.length > before);
    } finally {
      explicit.dispose();
      consumed.dispose();
      ui.dispose();
    }
  });

  it("retires a pending run when the last detached registration is released", async () => {
    let hub;
    let release;
    let signal;
    const ui = Main.consumeLinterUI({
      name: "pending-lease-spec-ui",
      attach: (value) => (hub = value),
    });
    const consumed = Main.consumeLinter({
      ...provider,
      lint: (target, options) => {
        signal = options.signal;
        return new Promise((resolve) => {
          release = () =>
            resolve([
              {
                severity: "hint",
                excerpt: "retired registration",
                location: {
                  buffer: target.getBuffer(),
                  position: [
                    [0, 0],
                    [0, 1],
                  ],
                },
              },
            ]);
        });
      },
    });
    editor = lumine.workspace.buildTextEditor();
    editor.setText("word\n");
    const registration = Main.provideLinterEditors()(editor);
    const pass = Main.provideLinterLint().lintEditor(editor);
    let settled = false;
    pass.then(() => (settled = true));
    await conditionPromise(() => release);
    try {
      registration.dispose();
      await flushMicrotasks();
      assert.equal(settled, true);
      assert.equal(signal.aborted, true);
      assert.equal(editor.isDestroyed(), false);
      release();
      await pass;
      assert.deepEqual(hub.getMessages(), []);
    } finally {
      release();
      await pass;
      registration.dispose();
      consumed.dispose();
      ui.dispose();
    }
  });

  // `lint: false` registers an editor for rendering only: the buffer is
  // patched so projected messages have marker layers to land on, but no
  // provider ever runs on the editor itself. This is the mode for a notebook
  // cell, whose diagnostics arrive against the notebook and reach the cell
  // through a linter.adapter projection.
  it("patches but never lints an editor registered with lint: false", async () => {
    const consumed = Main.consumeLinter(provider);
    const register = Main.provideLinterEditors();
    editor = lumine.workspace.buildTextEditor();
    editor.setText("word\n");
    const renderOnly = lumine.workspace.buildTextEditor();
    renderOnly.setText("word\n");

    const renderRegistration = register(renderOnly, { lint: false });
    assert.notEqual(renderOnly.getBuffer().linterUI, undefined);

    // A linted sibling is the clock: once the pipeline has run for it, the
    // render-only editor has had every opportunity it will ever get.
    const lintedRegistration = register(editor);
    await conditionPromise(() => lintedEditors.includes(editor));
    assert.equal(lintedEditors.includes(renderOnly), false);

    assert.doesNotThrow(() => renderRegistration.dispose());
    lintedRegistration.dispose();
    renderOnly.destroy();
    consumed.dispose();
  });

  it("renders a marker placed on a render-only editor's severity layer", () => {
    const register = Main.provideLinterEditors();
    editor = lumine.workspace.buildTextEditor();
    editor.setText("word\n");
    const buffer = editor.getBuffer();

    register(editor, { lint: false });

    // A projection targeting this buffer lands on the severity layers; the
    // render path must pick the marker up through the layer decoration.
    buffer.linterUI.severityLayers.error.markRange([
      [0, 0],
      [0, 4],
    ]);
    const byMarker = editor.decorationManager.decorationPropertiesByMarkerForScreenRowRange(0, 1);
    const classes = [...byMarker.values()].flat().map((properties) => properties.class);
    assert.equal(
      classes.some((value) => value?.includes("linter-text error")),
      true,
    );
  });
});
