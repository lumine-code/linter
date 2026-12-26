const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const { TextBuffer } = require("lumine");

describe("awaitable linter request consistency", () => {
  let instance;
  let editors;
  let buffers;
  let retained;
  let pending;
  let provider;
  const filePath = path.join(specDirectory, "request-consistency.txt");

  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  };
  const diagnostic = (editor, excerpt) => ({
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
  const excerpts = () =>
    instance.registryMessages?.messages.map((message) => message.excerpt) || [];
  const flush = async () => {
    for (let count = 0; count < 8; count++) await Promise.resolve();
  };
  const completed = (outcome) => outcome?.status === "completed";
  const cancelled = (outcome) => outcome?.status === "cancelled";
  const buildEditor = (options) => {
    const editor = lumine.workspace.buildTextEditor(options);
    editors.push(editor);
    if (!options?.buffer) editor.setText("before\n");
    return editor;
  };
  const buildBuffer = () => {
    const buffer = new TextBuffer({ text: "before\n", filePath });
    buffers.push(buffer);
    return buffer;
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
    lumine.config.set("linter.lintPreviewTabs", true);
    lumine.config.set("linter.ignoreGlob", "");
    lumine.config.set("linter.disabledProviders", []);
    editors = [];
    buffers = [];
    retained = [];
    pending = [];
    instance = new (require("../../lib/linter-main"))();
    instance.registryEditorsInit();
    provider = {
      name: "request-consistency-provider",
      scope: "file",
      grammarScopes: ["*"],
      lintsOnChange: false,
      lint(editor, { signal } = {}) {
        const request = { ...deferred(), editor, text: editor.getText(), signal };
        pending.push(request);
        return request.promise;
      },
    };
    instance.addLinter(provider);
  });

  afterEach(async () => {
    instance.dispose();
    for (const request of pending) request.resolve(null);
    for (const editor of editors) if (!editor.isDestroyed()) editor.destroy();
    for (const buffer of retained) if (buffer.isAlive()) buffer.release();
    for (const buffer of buffers) if (buffer.isAlive()) buffer.destroy();
    await Promise.allSettled(buffers.map((buffer) => buffer.fileWatchStartPromise));
  });

  for (const mutation of ["text", "path", "grammar"]) {
    it(`does not publish diagnostics for a live editor's earlier ${mutation}`, async () => {
      const editor = buildEditor();
      editor.getBuffer().setPath(filePath);
      const pass = instance.lintEditor(editor);
      await conditionPromise(() => pending.length === 1);
      if (mutation === "text") editor.setText("after\n");
      if (mutation === "path") editor.getBuffer().setPath(`${filePath}.renamed`);
      if (mutation === "grammar") {
        await lumine.packages.activatePackage("language-javascript");
        editor.setGrammar(lumine.grammars.grammarForScopeName("source.js"));
      }
      pending[0].resolve([diagnostic(editor, "obsolete result")]);
      await pass;
      assert.deepEqual(excerpts(), []);
    });
  }

  it("does not publish diagnostics after the live text changes and then returns to its old value", async () => {
    const editor = buildEditor();
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => pending.length === 1);
    editor.setText("intermediate\n");
    editor.setText("before\n");
    pending[0].resolve([diagnostic(editor, "obsolete revision")]);
    await pass;
    assert.deepEqual(excerpts(), []);
  });

  it("keeps a paused buffer paused while a previously started provider completes", async () => {
    const editor = buildEditor();
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => pending.length === 1);
    instance.registryEditors.disableTextEditorBuffer(editor);
    pending[0].resolve([diagnostic(editor, "result after pause")]);
    await pass;
    assert.deepEqual(excerpts(), []);
  });

  it("invalidates the paused generation even if the buffer is enabled again before completion", async () => {
    const editor = buildEditor();
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => pending.length === 1);
    instance.registryEditors.disableTextEditorBuffer(editor);
    instance.registryEditors.enableTextEditorBuffer(editor);
    pending[0].resolve([diagnostic(editor, "result from paused generation")]);
    await pass;
    assert.deepEqual(excerpts(), []);
  });

  it("cancels a destroyed editor even while its buffer remains owned by its caller", async () => {
    const editor = buildEditor();
    const buffer = editor.getBuffer();
    buffer.retain();
    retained.push(buffer);
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => pending.length === 1);
    const result = diagnostic(editor, "closed editor");
    editor.destroy();
    assert.equal(buffer.isAlive(), true);
    pending[0].resolve([result]);
    assert.equal(cancelled(await pass), true);
    assert.deepEqual(excerpts(), []);
  });

  it("does not notify a provider failure for an obsolete live-buffer revision", async () => {
    const editor = buildEditor();
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    const addError = mock.method(lumine.notifications, "addError", () => addErrorResult);
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => pending.length === 1);
    editor.setText("after\n");
    pending[0].reject(new Error("tool rejected the previous text"));
    await pass;
    assert.equal(addError.mock.callCount(), 0);
    assert.deepEqual(excerpts(), []);
  });

  it("keeps the newer live-buffer intent when an older detached snapshot becomes ready later", async () => {
    const original = buildBuffer();
    const ready = deferred();
    const build = lumine.workspace.buildTextEditor.bind(lumine.workspace);
    let snapshot;
    mock.method(lumine.workspace, "buildTextEditor", (options) => {
      const editor = build(options);
      editors.push(editor);
      if (!snapshot) {
        snapshot = editor;
        const setGrammar = editor.setGrammar.bind(editor);
        mock.method(editor, "setGrammar", (grammar) => {
          setGrammar(grammar);
          Object.defineProperty(editor.getBuffer().getLanguageMode(), "ready", {
            value: ready.promise,
          });
        });
      }
      return editor;
    });
    provider.lint = (editor) => [
      diagnostic(editor, editor === snapshot ? "older intent" : "newer intent"),
    ];
    const older = instance.lintBuffer(original);
    assert.notEqual(snapshot, undefined);
    const live = lumine.workspace.buildTextEditor({ buffer: original });
    assert.equal(completed(await instance.lintEditor(live)), true);
    assert.deepEqual(excerpts(), ["newer intent"]);
    ready.resolve();
    await older;
    assert.deepEqual(excerpts(), ["newer intent"]);
  });

  it("keeps the newest detached intent when snapshots finish grammar preparation out of order", async () => {
    const original = buildBuffer();
    const gates = [];
    const snapshots = [];
    const build = lumine.workspace.buildTextEditor.bind(lumine.workspace);
    mock.method(lumine.workspace, "buildTextEditor", (options) => {
      const editor = build(options);
      editors.push(editor);
      snapshots.push(editor);
      const ready = deferred();
      gates.push(ready);
      const setGrammar = editor.setGrammar.bind(editor);
      mock.method(editor, "setGrammar", (grammar) => {
        setGrammar(grammar);
        Object.defineProperty(editor.getBuffer().getLanguageMode(), "ready", {
          value: ready.promise,
        });
      });
      return editor;
    });
    provider.lint = (editor) => [
      diagnostic(editor, editor === snapshots[0] ? "older intent" : "newer intent"),
    ];
    const older = instance.lintBuffer(original);
    const newer = instance.lintBuffer(original);
    gates[1].resolve();
    await newer;
    assert.deepEqual(excerpts(), ["newer intent"]);
    gates[0].resolve();
    await older;
    assert.deepEqual(excerpts(), ["newer intent"]);
  });

  it("waits for every selected provider when one fails before another publishes", async () => {
    const editor = buildEditor();
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    mock.method(lumine.notifications, "addError", () => addErrorResult);
    instance.addLinter({ ...provider, name: "second-consistency-provider" });
    let settled = false;
    const pass = instance.lintEditor(editor).then((outcome) => {
      settled = true;
      return outcome;
    });
    await conditionPromise(() => pending.length === 2);
    pending[0].reject(new Error("one provider failed"));
    await flush();
    assert.equal(settled, false);
    pending[1].resolve([diagnostic(editor, "successful provider")]);
    const result = await pass;
    assert.equal(result.status, "failed");
    assert.ok(
      result.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, provider.name) &&
          isDeepStrictEqual(item.status, "failed") &&
          isDeepStrictEqual(item.reason, "provider-error") &&
          isDeepStrictEqual(item.error, "one provider failed"),
      ),
    );
    assert.ok(
      result.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, "second-consistency-provider") &&
          isDeepStrictEqual(item.status, "published") &&
          isDeepStrictEqual(item.messageCount, 1),
      ),
    );
    assert.deepEqual(excerpts(), ["successful provider"]);
  });

  it("completes a no-provider pass without pretending diagnostics were published", async () => {
    const editor = buildEditor();
    instance.deleteLinter(provider);
    assert.equal(completed(await instance.lintEditor(editor)), true);
    assert.deepEqual(excerpts(), []);
  });

  it("contains malformed provider results and still awaits every healthy provider", async () => {
    const editor = buildEditor();
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    const addError = mock.method(lumine.notifications, "addError", () => addErrorResult);
    const addWarning = mock.method(lumine.notifications, "addWarning", () => {});
    provider.lint = () => [null];
    instance.addLinter({
      ...provider,
      name: "healthy-consistency-provider",
      lint(target) {
        const request = { ...deferred(), editor: target };
        pending.push(request);
        return request.promise;
      },
    });
    let settled = false;
    const pass = instance.lintEditor(editor).then(
      (outcome) => {
        settled = true;
        return outcome;
      },
      (error) => {
        settled = true;
        return error;
      },
    );
    await conditionPromise(() => pending.length === 1);
    await flush();
    assert.equal(settled, false);
    pending[0].resolve([diagnostic(editor, "healthy result")]);
    const result = await pass;
    assert.equal(result.status, "failed");
    assert.ok(
      result.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, provider.name) &&
          isDeepStrictEqual(item.status, "failed") &&
          isDeepStrictEqual(item.reason, "invalid-messages") &&
          isDeepStrictEqual(item.messageCount, 0),
      ),
    );
    assert.equal(addWarning.mock.callCount(), 1);
    assert.equal(addError.mock.callCount(), 0);
    assert.deepEqual(excerpts(), ["healthy result"]);
  });

  it("reports grammar timeout before invoking a provider and consumes late failure", async (t) => {
    const editor = buildEditor();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const grammar = deferred();
    const settle = mock.method(editor, "whenGrammarSettled", () => grammar.promise);
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => settle.mock.callCount() > 0);
    t.mock.timers.tick(30000);
    t.mock.timers.reset();
    assert.deepEqual(await pass, { status: "failed", reason: "grammar-timeout", providers: [] });
    assert.equal(settle.mock.calls.at(-1).arguments[0].signal.reason, "grammar-timeout");
    grammar.reject(new Error("obsolete grammar"));
    await flush();
    assert.deepEqual(pending, []);
  });

  it("ignores late results after a provider has timed out", async (t) => {
    const editor = buildEditor();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    const addError = mock.method(lumine.notifications, "addError", () => addErrorResult);
    const pass = instance.lintEditor(editor);
    await conditionPromise(() => pending.length === 1);
    t.mock.timers.tick(30000);
    t.mock.timers.reset();
    const result = await pass;
    assert.equal(result.status, "failed");
    assert.equal(pending[0].signal.reason, "timeout");
    assert.ok(
      result.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, provider.name) &&
          isDeepStrictEqual(item.status, "failed") &&
          isDeepStrictEqual(item.reason, "timeout") &&
          isDeepStrictEqual(item.messageCount, 0),
      ),
    );
    assert.equal(addError.mock.callCount(), 1);
    pending[0].resolve([diagnostic(editor, "result after deadline")]);
    await flush();
    assert.deepEqual(excerpts(), []);
  });

  it("pairs progress events when a begin listener synchronously disposes the hub", async () => {
    const editor = buildEditor();
    const progress = [];
    const lintResult = [];
    const lint = mock.method(provider, "lint", () => lintResult);
    instance.setUIBeginLintingCallback((event) => {
      progress.push({ kind: "begin", number: event.number });
      instance.dispose();
    });
    instance.setUIFinishLintingCallback((event) =>
      progress.push({ kind: "finish", number: event.number }),
    );
    assert.equal(cancelled(await instance.lintEditor(editor)), true);
    assert.equal(lint.mock.callCount(), 0);
    assert.deepEqual(
      progress.map((event) => event.kind),
      ["begin", "finish"],
    );
    assert.equal(progress[1]?.number, progress[0]?.number);
  });

  it("contains an unprintable provider rejection without cancelling a healthy sibling", async () => {
    const editor = buildEditor();
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    mock.method(lumine.notifications, "addError", () => addErrorResult);
    provider.lint = () => Promise.reject(Object.create(null));
    instance.addLinter({
      ...provider,
      name: "healthy-rejection-provider",
      lint(target) {
        const request = { ...deferred(), editor: target };
        pending.push(request);
        return request.promise;
      },
    });
    let settled = false;
    const pass = instance.lintEditor(editor).then((outcome) => {
      settled = true;
      return outcome;
    });
    await conditionPromise(() => pending.length === 1);
    await flush();
    assert.equal(settled, false);
    pending[0].resolve([diagnostic(editor, "healthy after opaque rejection")]);
    const result = await pass;
    assert.equal(result.status, "failed");
    assert.ok(
      result.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, provider.name) &&
          isDeepStrictEqual(item.status, "failed") &&
          isDeepStrictEqual(item.reason, "provider-error"),
      ),
    );
    assert.ok(
      result.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, "healthy-rejection-provider") &&
          isDeepStrictEqual(item.status, "published") &&
          isDeepStrictEqual(item.messageCount, 1),
      ),
    );
    assert.deepEqual(excerpts(), ["healthy after opaque rejection"]);
  });

  it("supersedes only the shared project provider while both buffers' file providers finish", async () => {
    const first = buildEditor();
    const second = buildEditor();
    first.getBuffer().setPath(`${filePath}.first`);
    second.getBuffer().setPath(`${filePath}.second`);
    const record =
      (kind) =>
      (editor, { signal }) => {
        const request = { ...deferred(), kind, editor, signal };
        pending.push(request);
        return request.promise;
      };
    provider.lint = record("file");
    const project = {
      ...provider,
      name: "shared-project-consistency-provider",
      scope: "project",
      lint: record("project"),
    };
    instance.addLinter(project);
    let firstSettled = false;
    const firstPass = instance.lintEditor(first).then((result) => {
      firstSettled = true;
      return result;
    });
    await conditionPromise(() => pending.length === 2);
    const secondPass = instance.lintEditor(second);
    await conditionPromise(() => pending.length === 4);
    const requestFor = (kind, editor) =>
      pending.find((request) => request.kind === kind && request.editor === editor);
    const firstProject = requestFor("project", first);
    const firstFile = requestFor("file", first);
    assert.equal(firstProject.signal.aborted, true);
    assert.equal(firstFile.signal.aborted, false);
    await flush();
    assert.equal(firstSettled, false);
    requestFor("file", second).resolve([diagnostic(second, "second file")]);
    requestFor("project", second).resolve([diagnostic(second, "new project")]);
    const secondResult = await secondPass;
    assert.equal(secondResult.status, "completed");
    assert.ok(
      secondResult.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, provider.name) &&
          isDeepStrictEqual(item.status, "published") &&
          isDeepStrictEqual(item.messageCount, 1),
      ),
    );
    assert.ok(
      secondResult.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, project.name) &&
          isDeepStrictEqual(item.status, "published") &&
          isDeepStrictEqual(item.messageCount, 1),
      ),
    );
    firstFile.resolve([diagnostic(first, "first file")]);
    const firstResult = await firstPass;
    assert.equal(firstResult.status, "cancelled");
    assert.equal(firstResult.reason, "superseded");
    assert.ok(
      firstResult.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, provider.name) &&
          isDeepStrictEqual(item.status, "published") &&
          isDeepStrictEqual(item.messageCount, 1),
      ),
    );
    assert.ok(
      firstResult.providers.some(
        (item) =>
          item != null &&
          isDeepStrictEqual(item.name, project.name) &&
          isDeepStrictEqual(item.status, "cancelled") &&
          isDeepStrictEqual(item.reason, "superseded") &&
          isDeepStrictEqual(item.messageCount, 0),
      ),
    );
    assert.deepEqual(excerpts().sort(), ["first file", "new project", "second file"]);
    firstProject.resolve([diagnostic(first, "obsolete project")]);
    await flush();
    assert.deepEqual(excerpts().sort(), ["first file", "new project", "second file"]);
  });

  for (const mutation of [
    "caller encoding",
    "caller text",
    "snapshot encoding",
    "snapshot text",
    "snapshot edit and revert",
  ]) {
    it(`cancels a detached pass on ${mutation} while preserving the caller's ownership`, async () => {
      const original = buildBuffer();
      const originalEncoding = original.getEncoding();
      const pass = instance.lintBuffer(original);
      await conditionPromise(() => pending.length === 1);
      const request = pending[0];
      const snapshot = request.editor.getBuffer();
      const lateResult = diagnostic(request.editor, "obsolete detached result");
      if (mutation === "caller encoding") original.setEncoding("latin1");
      if (mutation === "caller text") original.setText("caller changed\n");
      if (mutation === "snapshot encoding") {
        // A generic buffer helper can hold the public base mutator even when
        // the snapshot's override suppresses factory configuration changes.
        TextBuffer.prototype.setEncoding.call(snapshot, "latin1");
        assert.equal(snapshot.getEncoding(), "latin1");
      }
      if (mutation === "snapshot text" || mutation === "snapshot edit and revert") {
        snapshot.setText("snapshot changed\n");
        if (mutation === "snapshot edit and revert") snapshot.setText("before\n");
      }
      assert.equal(request.signal.aborted, true);
      let result;
      pass.then((outcome) => {
        result = outcome;
      });
      await flush();
      assert.equal(result?.status, "cancelled");
      // Finish the non-cooperative provider after observing cancellation so a
      // failing scheduler test also settles cleanly.
      request.resolve([lateResult]);
      const outcome = await pass;
      assert.equal(outcome.status, "cancelled");
      assert.ok(
        outcome.providers.some(
          (item) =>
            item != null &&
            isDeepStrictEqual(item.name, provider.name) &&
            isDeepStrictEqual(item.status, "cancelled") &&
            isDeepStrictEqual(item.messageCount, 0),
        ),
      );
      assert.deepEqual(excerpts(), []);
      assert.equal(original.isAlive(), true);
      if (mutation.startsWith("snapshot")) {
        assert.equal(original.getText(), "before\n");
        assert.equal(original.getEncoding(), originalEncoding);
      }
    });
  }
});
