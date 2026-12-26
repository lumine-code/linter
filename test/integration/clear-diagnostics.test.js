const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable } = require("lumine");

describe("clearing diagnostic decorations", () => {
  let editor;
  let element;
  let delegate;
  let split;
  let overview;
  let panelMessages;
  let previousSyntaxExecution;
  let main;

  beforeEach(async () => {
    main = require("../../lib/main");
    previousSyntaxExecution = lumine.grammars.syntaxExecution;
    lumine.grammars.syntaxExecution = "worker";
    const grammarPackage = await lumine.packages.activatePackage("language-python");
    await grammarPackage.resourceLoadPromise;
    lumine.config.setSchema("linter", {
      type: "object",
      properties: require("../../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", false);
    lumine.config.set("linter.lintOnChange", false);
    globalThis.attachToDOM(lumine.workspace.getElement());
    main.activate();
    editor = await lumine.workspace.open("clear-diagnostics.py");
    editor.setText("def work():\n    value = 1\n    return value\n");
    await editor.whenGrammarSettled();
    editor.update({ autoIndent: true, tabLength: 4, softTabs: true });
    element = editor.getElement();
    element.style.height = "600px";
    element.style.width = "800px";
    split = editor.copy();
    main.provideLinterEditors()(split, { lint: false });
    const splitElement = split.getElement();
    splitElement.style.height = "600px";
    splitElement.style.width = "800px";
    globalThis.attachToDOM(splitElement);
    panelMessages = [];
    main.consumeLinterUI({
      name: "clear-regression-panel",
      render: ({ messages }) => {
        panelMessages = messages;
      },
    });
    const props = main.provideMarkerLayer();
    overview = {
      editor,
      props,
      cache: new Map(),
      disposables: new CompositeDisposable(),
      update() {},
    };
    props.initialize(overview);
    delegate = main.provideLinterRegistry()({
      name: "clear-regression",
      markerInvalidation: "never",
    });
    delegate.setMessages(editor.getPath(), [
      {
        severity: "error",
        tags: ["unnecessary", "deprecated"],
        excerpt: "Retained diagnostic",
        location: {
          file: editor.getPath(),
          position: [
            [2, 4],
            [2, 10],
          ],
        },
      },
    ]);
  });

  afterEach(() => {
    overview?.disposables.dispose();
    main.deactivate();
    split?.destroy();
    editor?.destroy();
    lumine.grammars.syntaxExecution = previousSyntaxExecution;
  });

  const painted = (target = editor) => {
    const view = target.getElement();
    view.getComponent().updateSync();
    return view.querySelectorAll(
      ".linter-text, .linter-line-number, .linter-tag-unnecessary, .linter-tag-deprecated",
    ).length;
  };

  const expectCleared = () => {
    assert.deepEqual(main.provideLinterHub().getMessages(), []);
    assert.deepEqual(panelMessages, []);
    const state = editor.getBuffer().linterUI;
    assert.equal(state.markerMap.size, 0);
    for (const layer of [
      ...Object.values(state.severityLayers),
      ...Object.values(state.tagLayers),
    ]) {
      assert.equal(layer.getMarkerCount(), 0);
    }
    assert.equal(painted(), 0);
    assert.equal(painted(split), 0);
    // null means the already-empty overview is unchanged.
    assert.deepEqual(overview.props.getItems(overview) ?? [], []);
  };

  for (const action of ["none", "newline", "undo-redo", "apply-edits", "replace-all"]) {
    it(`removes severity and tag markers after ${action}`, async () => {
      assert.ok(painted() > 0);
      assert.ok(painted(split) > 0);
      assert.ok(overview.props.getItems(overview).length > 0);
      if (action !== "none") {
        editor.setCursorBufferPosition([1, Infinity]);
        if (action === "apply-edits") {
          await editor.getBuffer().applyTextEdits([
            {
              range: editor.getSelectedBufferRange(),
              text: "\n    ",
            },
          ]);
        } else if (action === "replace-all") {
          await editor.getBuffer().replaceAllMatches(/value/g, "result");
        } else {
          const insertion = editor.insertNewline();
          assert.equal(typeof insertion.then, "function");
          await insertion;
        }
        if (action === "undo-redo") {
          editor.undo();
          editor.redo();
        }
        assert.ok(painted() > 0);
      }
      lumine.commands.dispatch(lumine.workspace.getElement(), "linter:clear");
      expectCleared();
      if (action !== "none") {
        editor.undo();
        expectCleared();
        editor.redo();
        expectCleared();
        lumine.commands.dispatch(lumine.workspace.getElement(), "linter:clear");
        expectCleared();
      }
    });
  }

  it("does not revive withdrawn diagnostics before a later clear command", async () => {
    assert.ok(painted() > 0);
    editor.setCursorBufferPosition([1, Infinity]);
    await editor.insertNewline();
    delegate.clearMessages();
    expectCleared();
    editor.undo();
    lumine.commands.dispatch(lumine.workspace.getElement(), "linter:clear");
    expectCleared();
  });

  for (const clear of ["command", "hub"])
    it(`repairs already orphaned decorations through the ${clear} when the registry is empty`, () => {
      const buffer = editor.getBuffer();
      const state = buffer.linterUI;
      const unrelated = buffer.addMarkerLayer().markRange([
        [0, 0],
        [0, 1],
      ]);
      const snapshots = [
        ...Object.values(state.severityLayers),
        ...Object.values(state.tagLayers),
      ].map((layer) => [layer, layer.createEagerSnapshot()]);
      main.provideLinterHub().clearMessages();
      expectCleared();
      // Reproduce annotations restored by an older core after their provider
      // forgot them. Clear must recover this state as well as prevent new ones.
      buffer.transact(() => {
        for (const [layer, snapshot] of snapshots) {
          layer.restoreFromSnapshot(snapshot, false);
          buffer.markerLayersWithPendingUpdateEvents.add(layer);
        }
      });
      assert.deepEqual(main.provideLinterHub().getMessages(), []);
      assert.equal(state.markerMap.size, 0);
      assert.ok(painted() > 0);
      if (clear === "command")
        lumine.commands.dispatch(lumine.workspace.getElement(), "linter:clear");
      else main.provideLinterHub().clearMessages();
      expectCleared();
      assert.equal(unrelated.isDestroyed(), false);
      assert.deepEqual(unrelated.getRange().serialize(), [
        [0, 0],
        [0, 1],
      ]);
    });

  it("keeps cleared diagnostics gone when an already accepted Enter finishes preparing", async () => {
    const mode = editor.getBuffer().getLanguageMode();
    const prepareInputIndentation = mode.prepareInputIndentation.bind(mode);
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let started;
    const preparing = new Promise((resolve) => {
      started = resolve;
    });
    mock.method(mode, "prepareInputIndentation", async (...args) => {
      const result = prepareInputIndentation(...args);
      started();
      await gate;
      return result;
    });
    editor.setCursorBufferPosition([1, Infinity]);
    const before = editor.getText();
    const insertion = editor.insertNewline();
    try {
      await preparing;
      lumine.commands.dispatch(lumine.workspace.getElement(), "linter:clear");
      expectCleared();
      assert.equal(editor.getText(), before);
    } finally {
      release();
    }
    await insertion;
    assert.equal(editor.getText(), "def work():\n    value = 1\n    \n    return value\n");
    expectCleared();
    editor.undo();
    expectCleared();
    editor.redo();
    expectCleared();
  });
});
