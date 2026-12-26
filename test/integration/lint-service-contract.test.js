const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const { TextBuffer } = require("lumine");

describe("the awaitable lint service contract", () => {
  let Main;
  let service;
  let provider;
  let edges;
  let buffers;
  let editors;
  let calls;
  let runs;
  let passes;
  const filePath = path.join(specDirectory, "lint-service-contract.py");
  const status = (result) => result.status;
  const diagnostic = (editor, excerpt = "fresh") => ({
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

  function register(entry = provider) {
    const edge = Main.consumeLinter(entry);
    edges.push(edge);
    return edge;
  }

  function namedBuffer() {
    const buffer = new TextBuffer({ text: "word\n", filePath });
    buffers.push(buffer);
    return buffer;
  }

  async function openEditor() {
    const editor = await lumine.workspace.open();
    editor.getBuffer().setPath(filePath);
    editor.setText("word\n");
    editors.push(editor);
    return editor;
  }

  function track(promise) {
    passes.push(promise);
    return promise;
  }

  function deferProvider() {
    provider.lint = (editor, options) =>
      new Promise((resolve) => {
        const run = { editor, options, resolve };
        calls.push(run);
        runs.push(run);
      });
  }

  async function messages(wantedPath = filePath) {
    const result = await Main.provideMcpTools()[0].execute({ filePath: wantedPath });
    return result.messages;
  }

  async function within(promise) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("not-settled"), 300);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    lumine.config.setSchema("linter", {
      type: "object",
      properties: require("../../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", false);
    lumine.config.set("linter.lintOnChange", false);
    Main = require("../../lib/main");
    Main.activate();
    service = Main.provideLinterLint();
    edges = [];
    buffers = [];
    editors = [];
    calls = [];
    runs = [];
    passes = [];
    provider = {
      name: "lint-contract-spec",
      scope: "file",
      grammarScopes: ["*"],
      lintsOnChange: false,
      lint(editor, options) {
        calls.push({ editor, options });
        return [diagnostic(editor)];
      },
    };
    register();
  });

  afterEach(async () => {
    for (const run of runs) run.resolve([]);
    await Promise.allSettled(passes);
    for (const edge of edges.reverse()) edge.dispose();
    for (const editor of editors) if (!editor.isDestroyed()) editor.destroy();
    for (const buffer of buffers) if (!buffer.isDestroyed()) buffer.destroy();
    Main.deactivate();
    await Promise.allSettled(buffers.map((buffer) => buffer.fileWatchStartPromise));
  });

  it("publishes named-buffer diagnostics before completion can be followed by MCP readout", async () => {
    const buffer = namedBuffer();
    const result = await track(service.lintBuffer(buffer));
    assert.equal(status(result), "completed");
    assert.deepEqual(
      (await messages()).map((message) => message.excerpt),
      ["fresh"],
    );
    assert.equal((await messages())[0].file, filePath);
    assert.equal(buffer.isAlive(), true);
    assert.equal(result.reason, null);
    assert.equal(result.providers[0].name, provider.name);
    assert.equal(result.providers[0].status, "published");
    assert.equal(result.providers[0].messageCount, 1);
  });

  for (const targetKind of ["editor", "buffer"]) {
    for (const change of ["edit", "rename"]) {
      it(`cancels a ${targetKind} pass whose target changed by ${change} during provider work`, async () => {
        deferProvider();
        const target = targetKind === "editor" ? await openEditor() : namedBuffer();
        const buffer = targetKind === "editor" ? target.getBuffer() : target;
        const pass = track(
          targetKind === "editor" ? service.lintEditor(target) : service.lintBuffer(target),
        );
        await conditionPromise(() => runs.length === 1);
        if (change === "edit") buffer.setText("changed\n");
        else buffer.setPath(path.join(specDirectory, "lint-service-renamed.py"));
        runs[0].resolve([diagnostic(runs[0].editor, "obsolete")]);
        const result = await pass;
        assert.equal(status(result), "cancelled");
        assert.deepEqual(await messages(buffer.getPath()), []);
        assert.equal(buffer.isAlive(), true);
        if (targetKind === "editor") assert.equal(target.isDestroyed(), false);
      });
    }
  }

  it("reports the superseded pass as cancelled while only the newest pass publishes", async () => {
    deferProvider();
    const buffer = namedBuffer();
    const older = track(service.lintBuffer(buffer));
    await conditionPromise(() => runs.length === 1);
    const newer = track(service.lintBuffer(buffer));
    await conditionPromise(() => runs.length === 2);
    runs[0].resolve([diagnostic(runs[0].editor, "old")]);
    assert.equal(status(await older), "cancelled");
    assert.deepEqual(await messages(), []);
    runs[1].resolve([diagnostic(runs[1].editor, "new")]);
    assert.equal(status(await newer), "completed");
    assert.deepEqual(
      (await messages()).map((message) => message.excerpt),
      ["new"],
    );
  });

  it("does not call providers when the caller's signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await track(service.lintBuffer(namedBuffer(), { signal: controller.signal }));
    assert.equal(status(result), "cancelled");
    assert.equal(calls.length, 0);
    assert.deepEqual(await messages(), []);
  });

  it("forwards a cancellation signal and settles without waiting for an uncooperative provider", async () => {
    deferProvider();
    const controller = new AbortController();
    const buffer = namedBuffer();
    const pass = track(service.lintBuffer(buffer, { signal: controller.signal }));
    await conditionPromise(() => runs.length === 1);
    assert.equal(typeof runs[0].options?.signal?.addEventListener, "function");
    controller.abort();
    assert.equal(status(await within(pass)), "cancelled");
    assert.equal(runs[0].options?.signal?.aborted, true);
    assert.equal(runs[0].editor.isDestroyed(), true);
    assert.equal(buffer.isAlive(), true);
    runs[0].resolve([diagnostic(runs[0].editor, "late")]);
    await pass;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(await messages(), []);
  });

  for (const operation of ["remove", "disable"]) {
    it(`cancels a pending provider when its registration is ${operation}d`, async () => {
      deferProvider();
      const pass = track(service.lintBuffer(namedBuffer()));
      await conditionPromise(() => runs.length === 1);
      if (operation === "remove") edges[0].dispose();
      else lumine.config.set("linter.disabledProviders", [provider.name]);
      assert.equal(status(await within(pass)), "cancelled");
      runs[0].resolve([diagnostic(runs[0].editor, "removed")]);
      await pass;
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(await messages(), []);
    });
  }

  it("cancels an outstanding pass promptly when its package generation deactivates", async () => {
    deferProvider();
    const buffer = namedBuffer();
    const pass = track(service.lintBuffer(buffer));
    await conditionPromise(() => runs.length === 1);
    Main.deactivate();
    assert.equal(status(await within(pass)), "cancelled");
    assert.equal(runs[0].editor.isDestroyed(), true);
    assert.equal(buffer.isAlive(), true);
    runs[0].resolve([diagnostic(runs[0].editor, "old generation")]);
    await pass;
    Main.activate();
    register();
    assert.deepEqual(await messages(), []);
  });

  it("keeps stale lint handles inert after reactivation instead of invoking the new generation", async () => {
    const old = service;
    Main.deactivate();
    Main.activate();
    register();
    const result = await old.lintBuffer(namedBuffer());
    assert.equal(status(result), "cancelled");
    assert.equal(calls.length, 0);
    assert.deepEqual(await messages(), []);
  });

  it("allows an old provider edge to clean up after deactivation without a live instance", () => {
    Main.deactivate();
    assert.doesNotThrow(() => edges[0].dispose());
    Main.activate();
  });

  it("binds provider-edge cleanup to the generation that registered the provider", async () => {
    const oldEdge = edges[0];
    Main.deactivate();
    Main.activate();
    register();
    oldEdge.dispose();
    const fresh = Main.provideLinterLint();
    assert.equal(status(await track(fresh.lintBuffer(namedBuffer()))), "completed");
    assert.equal(calls.length, 1);
    assert.deepEqual(
      (await messages()).map((message) => message.excerpt),
      ["fresh"],
    );
  });

  it("rejects fabricated editor models before calling their methods", async () => {
    const result = namedBuffer();
    const getBuffer = mock.fn(() => result);
    await assert.rejects(
      Promise.resolve().then(() => service.lintEditor({ getBuffer })),
      TypeError,
    );
    assert.equal(getBuffer.mock.callCount(), 0);
    assert.equal(calls.length, 0);
  });

  it("rejects fabricated buffer models before reading or subscribing to them", async () => {
    const isAlive = mock.fn(() => false);
    await assert.rejects(
      Promise.resolve().then(() => service.lintBuffer({ isAlive })),
      TypeError,
    );
    assert.equal(isAlive.mock.callCount(), 0);
    assert.equal(calls.length, 0);
  });

  it("rejects malformed caller signals before starting a provider", async () => {
    await assert.rejects(
      Promise.resolve().then(() =>
        service.lintBuffer(namedBuffer(), { signal: { aborted: false } }),
      ),
      TypeError,
    );
    assert.equal(calls.length, 0);
  });

  it("treats an absent target as a skipped request rather than a completed empty pass", async () => {
    for (const target of [null, undefined]) {
      for (const method of ["lintEditor", "lintBuffer"]) {
        const result = await service[method](target);
        assert.equal(status(result), "skipped");
        assert.equal(result.reason, "no-target");
        assert.deepEqual(result.providers, []);
      }
    }
    assert.equal(calls.length, 0);
  });

  it("applies preview policy to the requested editor when its pane is not active", async () => {
    const editor = await openEditor();
    const sourcePane = lumine.workspace.paneForItem(editor);
    sourcePane.setPendingItem(editor);
    const otherPane = sourcePane.splitRight();
    try {
      otherPane.activate();
      assert.equal(sourcePane.getPendingItem(), editor);
      assert.equal(lumine.workspace.getActivePane(), otherPane);
      lumine.config.set("linter.lintPreviewTabs", false);
      const result = await track(service.lintEditor(editor));
      assert.equal(result.status, "skipped");
      assert.equal(result.reason, "preview");
      assert.equal(calls.length, 0);
      assert.deepEqual(await messages(), []);
    } finally {
      otherPane.destroy();
    }
  });

  it("reports a provider failure explicitly while publishing successful providers before completion", async () => {
    mock.method(console, "error", () => {});
    const addErrorResult = { onDidDismiss() {} };
    mock.method(lumine.notifications, "addError", () => addErrorResult);
    const failingName = "lint-contract-failing";
    register({
      ...provider,
      name: failingName,
      lint() {
        throw new Error("deliberate provider failure");
      },
    });
    const result = await track(service.lintBuffer(namedBuffer()));
    assert.equal(status(result), "failed");
    assert.equal(result.reason, "provider-error");
    const success = result.providers?.find((entry) => entry.name === provider.name);
    const failure = result.providers?.find((entry) => entry.name === failingName);
    assert.equal(success?.status, "published");
    assert.equal(success?.messageCount, 1);
    assert.equal(failure?.status, "failed");
    assert.equal(typeof failure?.error, "string");
    assert.deepEqual(
      (await messages()).map((message) => message.excerpt),
      ["fresh"],
    );
  });

  it("distinguishes an unchanged provider from newly published diagnostics", async () => {
    const buffer = namedBuffer();
    await track(service.lintBuffer(buffer));
    provider.lint = () => null;
    const result = await track(service.lintBuffer(buffer));
    assert.equal(status(result), "completed");
    const unchanged = result.providers?.find((entry) => entry.name === provider.name);
    assert.equal(unchanged?.status, "unchanged");
    assert.equal(unchanged?.messageCount, 0);
    assert.deepEqual(
      (await messages()).map((message) => message.excerpt),
      ["fresh"],
    );
  });
});
