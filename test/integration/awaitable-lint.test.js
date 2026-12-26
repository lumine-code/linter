const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const { TextBuffer } = require("lumine");

describe("awaitable linter passes", () => {
  let instance;
  let targets;
  let provider;
  let originals;
  const filePath = path.join(specDirectory, "awaitable.py");
  const message = (editor, excerpt) => ({
    severity: "warning",
    excerpt,
    location: {
      buffer: editor.getBuffer(),
      position: [
        [0, 0],
        [0, 1],
      ],
    },
  });
  const messages = () => instance.registryMessages?.messages || [];
  const buffer = () => {
    const original = new TextBuffer({ text: "word\n", filePath });
    originals.push(original);
    return original;
  };

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    lumine.config.setSchema("linter", {
      type: "object",
      properties: require("../../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", false);
    lumine.config.set("linter.lintOnChange", false);
    targets = [];
    originals = [];
    instance = new (require("../../lib/linter-main"))();
    provider = {
      name: "awaitable-spec",
      scope: "file",
      grammarScopes: ["*"],
      lintsOnChange: false,
      lint(editor) {
        targets.push(editor);
        return [message(editor, editor.getText())];
      },
    };
    instance.addLinter(provider);
  });

  afterEach(async () => {
    instance.dispose();
    for (const editor of targets) if (!editor.isDestroyed()) editor.destroy();
    for (const original of originals) if (!original.isDestroyed()) original.destroy();
    // Destroying a buffer can cancel an observation that is still starting.
    await Promise.allSettled(originals.map((original) => original.fileWatchStartPromise));
  });

  it("publishes the finished pass before a following diagnostics read", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("fresh");
    let resolve;
    provider.lint = (target) =>
      new Promise((done) => {
        resolve = () => done([message(target, target.getText())]);
      });
    const pass = instance.lintEditor(editor);
    assert.deepEqual(messages(), []);
    await conditionPromise(() => resolve);
    resolve();
    assert.equal((await pass).status, "completed");
    assert.deepEqual(
      messages().map((entry) => entry.excerpt),
      ["fresh"],
    );
    editor.destroy();
  });

  it("does not snapshot a detached buffer explicitly assigned None", async () => {
    const original = buffer();
    lumine.grammars.assignGrammar(original, lumine.grammars.nullGrammar);
    const read = mock.method(original, "getText");
    assert.equal((await instance.lintBuffer(original)).reason, "no-grammar");
    assert.equal(read.mock.callCount(), 0);
    assert.deepEqual(targets, []);
  });

  it("does not snapshot a detached buffer automatically associated with None", async () => {
    const previous = lumine.config.get("core.customFileTypes");
    const original = buffer();
    const read = mock.method(original, "getText");
    try {
      lumine.config.set("core.customFileTypes", {
        [lumine.grammars.nullGrammar.scopeName]: ["py"],
      });
      assert.equal(lumine.grammars.getAssignedLanguageId(original), undefined);
      assert.equal((await instance.lintBuffer(original)).reason, "no-grammar");
      assert.equal(read.mock.callCount(), 0);
      assert.deepEqual(targets, []);
    } finally {
      if (previous === undefined) lumine.config.unset("core.customFileTypes");
      else lumine.config.set("core.customFileTypes", previous);
    }
  });

  it("lints a private snapshot without opening a tab or taking buffer ownership", async () => {
    const original = buffer();
    const items = lumine.workspace.getPaneItems().slice();
    const originalRefcount = original.refcount;
    assert.equal((await instance.lintBuffer(original)).status, "completed");
    assert.deepEqual(lumine.workspace.getPaneItems(), items);
    assert.equal(original.refcount, originalRefcount);
    assert.equal(original.isDestroyed(), false);
    assert.equal(original.getText(), "word\n");
    assert.equal(targets.length, 1);
    assert.equal(targets[0].isDestroyed(), true);
    assert.notEqual(targets[0].getBuffer(), original);
    assert.equal(messages()[0].location.buffer, original);
    original.destroy();
    assert.deepEqual(messages(), []);
  });

  it("captures lint input as an immutable source without reading the original full text", async () => {
    const original = buffer();
    const read = mock.method(original, "getText", () => {
      throw new Error("full original text read");
    });
    assert.equal((await instance.lintBuffer(original)).status, "completed");
    assert.equal(read.mock.callCount(), 0);
    assert.equal(targets.length, 1);
  });

  it("uses the existing pane editor when the buffer is open", async () => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(filePath);
    editor.setText("open");
    assert.equal((await instance.lintBuffer(editor.getBuffer())).status, "completed");
    assert.deepEqual(targets, [editor]);
    assert.equal(editor.isDestroyed(), false);
    editor.destroy();
  });

  it("prefers pane order to earlier embedded leases without enumerating all editors", async () => {
    const original = buffer();
    const embedded = lumine.workspace.buildTextEditor({ buffer: original });
    instance.registryEditorsInit();
    const lease = instance.registryEditors.registerEditor(embedded);
    const editor = lumine.workspace.buildTextEditor({ buffer: original });
    const pane = lumine.workspace.getActivePane();
    pane.addItem(editor);
    const left = editor.copy();
    const split = pane.splitLeft({ items: [left], activate: false });
    try {
      const scan = mock.method(lumine.workspace, "getTextEditors");
      const lookup = mock.method(lumine.workspace, "getTextEditorsForBuffer");
      for (const expected of [left, editor, embedded]) {
        scan.mock.resetCalls();
        lookup.mock.resetCalls();
        const pass = instance.lintBuffer(original);
        assert.equal(scan.mock.callCount(), 0);
        if (expected === embedded) assert.equal(lookup.mock.callCount(), 0);
        else
          assert.deepEqual(
            lookup.mock.calls.map((call) => call.arguments),
            [[original]],
          );
        assert.equal((await pass).status, "completed");
        assert.equal(targets.at(-1), expected);
        if (expected !== embedded) expected.destroy();
      }
    } finally {
      if (!split.isDestroyed()) split.destroy();
      lease.dispose();
      for (const target of [left, editor, embedded]) if (!target.isDestroyed()) target.destroy();
    }
  });

  it("discards an older detached request for the same original buffer", async () => {
    const original = buffer();
    const pending = [];
    provider.lint = (editor) => new Promise((resolve) => pending.push({ editor, resolve }));
    const first = instance.lintBuffer(original);
    await conditionPromise(() => pending.length === 1);
    const second = instance.lintBuffer(original);
    await conditionPromise(() => pending.length === 2);
    pending[1].resolve([message(pending[1].editor, "new")]);
    assert.equal((await second).status, "completed");
    pending[0].resolve([message(pending[0].editor, "old")]);
    assert.equal((await first).status, "cancelled");
    assert.deepEqual(
      messages().map((entry) => entry.excerpt),
      ["new"],
    );
    assert.equal(
      pending.every((entry) => entry.editor.isDestroyed()),
      true,
    );
    original.destroy();
  });

  for (const change of ["edit", "rename", "destroy"]) {
    it(`discards snapshot results after the original buffer's ${change}`, async () => {
      const original = buffer();
      let target, resolve;
      provider.lint = (editor) =>
        new Promise((done) => {
          target = editor;
          resolve = done;
        });
      const pass = instance.lintBuffer(original);
      await conditionPromise(() => resolve);
      if (change === "edit") original.setText("new text");
      if (change === "rename") original.setPath(`${filePath}.renamed`);
      if (change === "destroy") {
        original.destroy();
        assert.equal(target.isDestroyed(), true);
      }
      resolve([message(target, "stale")]);
      assert.equal((await pass).status, "cancelled");
      assert.deepEqual(messages(), []);
      assert.equal(target.isDestroyed(), true);
      if (!original.isDestroyed()) original.destroy();
    });
  }

  it("skips disabled and ignored buffers and buffers without a path", async () => {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(filePath);
    instance.registryEditorsInit();
    instance.registryEditors.disableTextEditorBuffer(editor);
    const disabled = await instance.lintBuffer(editor.getBuffer());
    assert.equal(disabled.status, "skipped");
    assert.equal(disabled.reason, "disabled");
    const original = buffer();
    // Match this buffer even when the checkout itself is in a hidden directory.
    lumine.config.set("linter.ignoreGlob", filePath.replace(/\\/g, "/"));
    const ignored = await instance.lintBuffer(original);
    assert.equal(ignored.status, "skipped");
    assert.equal(ignored.reason, "ignored");
    original.setPath(null);
    const pathless = await instance.lintBuffer(original);
    assert.equal(pathless.status, "skipped");
    assert.equal(pathless.reason, "no-path");
    assert.deepEqual(targets, []);
    original.destroy();
    editor.destroy();
  });

  it("destroys the snapshot when a provider fails", async () => {
    const original = buffer();
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    mock.method(lumine.notifications, "addError", () => addErrorResult);
    provider.lint = (editor) => {
      targets.push(editor);
      throw new Error("provider failed");
    };
    const result = await instance.lintBuffer(original);
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "provider-error");
    assert.equal(result.providers[0].status, "failed");
    assert.equal(result.providers[0].error, "provider failed");
    assert.equal(targets[0].isDestroyed(), true);
    assert.equal(original.isDestroyed(), false);
    original.destroy();
  });

  it("rejects pending results and new requests after disposal", async () => {
    const original = buffer();
    let target, resolve;
    provider.lint = (editor) =>
      new Promise((done) => {
        target = editor;
        resolve = done;
      });
    const pass = instance.lintBuffer(original);
    await conditionPromise(() => resolve);
    instance.dispose();
    assert.equal(target.isDestroyed(), true);
    resolve([message(target, "obsolete")]);
    assert.equal((await pass).status, "cancelled");
    const stale = await instance.lintBuffer(original);
    assert.equal(stale.status, "cancelled");
    assert.equal(stale.reason, "disposed");
    assert.deepEqual(messages(), []);
    assert.equal(target.isDestroyed(), true);
    original.destroy();
  });

  for (const teardown of ["package disposal", "buffer destruction"]) {
    it(`releases a snapshot waiting for its grammar after ${teardown}`, async () => {
      const original = buffer();
      const build = lumine.workspace.buildTextEditor.bind(lumine.workspace);
      let resolveReady, target;
      const ready = new Promise((resolve) => {
        resolveReady = resolve;
      });
      mock.method(provider, "lint");
      mock.method(lumine.workspace, "buildTextEditor", (options) => {
        target = build(options);
        targets.push(target);
        mock.method(target, "whenGrammarSettled", () => ready);
        return target;
      });
      const pass = instance.lintBuffer(original);
      assert.equal(target.isDestroyed(), false);
      if (teardown === "package disposal") instance.dispose();
      else original.destroy();
      assert.equal(target.isDestroyed(), true);
      resolveReady();
      assert.equal((await pass).status, "cancelled");
      assert.equal(provider.lint.mock.callCount(), 0);
      assert.deepEqual(messages(), []);
    });
  }

  it("keeps provider registration state private to each registry", async () => {
    const other = new (require("../../lib/linter-registry"))();
    other.addLinter(provider);
    const editor = await lumine.workspace.open();
    let resolve;
    const received = [];
    other.onDidUpdateMessages((event) => received.push(event));
    provider.lint = (target) =>
      new Promise((done) => {
        resolve = () => done([message(target, "independent")]);
      });
    const pass = other.lint({ editor });
    await conditionPromise(() => resolve);
    instance.deleteLinter(provider);
    resolve();
    assert.equal((await pass).status, "completed");
    assert.equal(received.length, 1);
    assert.deepEqual(Object.keys(provider).sort(), [
      "grammarScopes",
      "lint",
      "lintsOnChange",
      "name",
      "scope",
    ]);
    other.dispose();
    editor.destroy();
  });

  it("keeps a service handle tied to the generation that supplied it", async () => {
    const Main = require("../../lib/main");
    Main.activate();
    const old = Main.provideLinterLint();
    Main.deactivate();
    Main.activate();
    const editor = await lumine.workspace.open();
    try {
      const stale = await old.lintEditor(editor);
      assert.equal(stale.status, "cancelled");
      assert.equal(stale.reason, "disposed");
      assert.equal((await Main.provideLinterLint().lintEditor(editor)).status, "completed");
    } finally {
      Main.deactivate();
      editor.destroy();
    }
  });
});
