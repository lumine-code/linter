const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
let LinterRegistry;

describe("lib/linter-registry", () => {
  let registry;
  let linter;
  let linted;

  const messageFor = (editor, excerpt) => ({
    severity: "warning",
    excerpt,
    location: {
      buffer: editor.getBuffer(),
      position: [
        [0, 0],
        [0, 0],
      ],
    },
  });

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    LinterRegistry = require("../../lib/linter-registry");
    // The registry reads these when it is constructed, and the schema that
    // supplies their defaults is only registered once the package activates.
    lumine.config.set("linter.lintOnChange", true);
    lumine.config.set("linter.lintPreviewTabs", true);
    lumine.config.set("linter.ignoreGlob", "**/*.min.{js,css}");
    lumine.config.set("linter.disabledProviders", []);

    linted = [];
    registry = new LinterRegistry();
    linter = {
      name: "spec",
      scope: "file",
      lintsOnChange: true,
      grammarScopes: ["*"],
      lint(editor) {
        linted.push(editor);
        return [];
      },
    };
    registry.addLinter(linter);
  });

  afterEach(() => {
    registry.dispose();
  });

  it("lints an editor with a path", async () => {
    const editor = await lumine.workspace.open(__filename);

    await registry.lint({ editor });

    assert.deepEqual(linted, [editor]);
    editor.destroy();
  });

  it("clears a run's timeout when its provider finishes", async () => {
    const editor = await lumine.workspace.open(__filename);
    const timeoutID = 42;
    mock.method(globalThis, "setTimeout", () => timeoutID);
    const clearTimeout = mock.method(globalThis, "clearTimeout", () => {});

    await registry.lint({ editor });

    assert.ok(
      clearTimeout.mock.calls.some((call) => isDeepStrictEqual(call.arguments, [timeoutID])),
    );
    editor.destroy();
  });

  it("lints a buffer that has never been saved", async () => {
    const editor = await lumine.workspace.open();

    await registry.lint({ editor });

    assert.deepEqual(linted, [editor]);
    editor.destroy();
  });

  for (const policy of ["unregistered", "disabled", "on-change disabled", "empty grammar scopes"]) {
    it(`skips syntax preparation with ${policy} providers`, async () => {
      const editor = await lumine.workspace.open();
      const settle = mock.method(editor, "whenGrammarSettled", () => {});
      const exact = mock.method(editor, "getScopeDescriptorsForBufferPositions", () => {});
      if (policy === "unregistered") registry.deleteLinter(linter);
      if (policy === "disabled") registry.setDisabledProviders([linter.name]);
      if (policy === "on-change disabled") linter.lintsOnChange = false;
      if (policy === "empty grammar scopes") linter.grammarScopes = [];
      try {
        const pass = await registry.lint({ editor, trigger: "change" });
        assert.deepEqual(pass, { status: "completed", reason: null, providers: [] });
        assert.equal(settle.mock.callCount(), 0);
        assert.equal(exact.mock.callCount(), 0);
      } finally {
        editor.destroy();
      }
    });
  }

  it("selects wildcard providers without querying scopes and still supplies settled syntax", async () => {
    const editor = await lumine.workspace.open();
    const exact = mock.method(editor, "getScopeDescriptorsForBufferPositions", () => {});
    let resolve;
    const whenGrammarSettledResult = new Promise((done) => (resolve = done));
    mock.method(editor, "whenGrammarSettled", () => whenGrammarSettledResult);
    try {
      const pass = registry.lint({ editor });
      assert.deepEqual(linted, []);
      resolve(true);
      assert.equal((await pass).status, "completed");
      assert.deepEqual(linted, [editor]);
      assert.equal(exact.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  it("selects scoped providers with one exact query over all cursor positions", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("first\nsecond");
    editor.setCursorBufferPosition([0, 1]);
    editor.addCursorAtBufferPosition([1, 1]);
    linter.grammarScopes = ["meta.embedded.test"];
    for (const cursor of editor.getCursors())
      mock.method(cursor, "getScopeDescriptor", () => {
        throw new Error("unexpected presentation scope");
      });
    const getScopeDescriptorsForBufferPositionsResult = [
      editor.getRootScopeDescriptor(),
      { getScopesArray: () => ["meta.embedded.test"] },
    ];
    const exact = mock.method(
      editor,
      "getScopeDescriptorsForBufferPositions",
      async () => getScopeDescriptorsForBufferPositionsResult,
    );
    const settle = mock.method(editor, "whenGrammarSettled", async () => true);
    try {
      const pass = await registry.lint({ editor });
      assert.equal(pass.status, "completed");
      assert.deepEqual(linted, [editor]);
      assert.equal(exact.mock.callCount(), 1);
      assert.deepEqual(exact.mock.calls.at(-1).arguments[0], editor.getCursorBufferPositions());
      assert.equal(settle.mock.callCount(), 1);
      assert.equal(
        exact.mock.calls.at(-1).arguments[1].signal,
        settle.mock.calls.at(-1).arguments[0].signal,
      );
    } finally {
      editor.destroy();
    }
  });

  it("leaves unrelated syntax unsettled when exact scopes rule out every provider", async () => {
    const editor = await lumine.workspace.open();
    linter.grammarScopes = ["source.unrelated"];
    const getScopeDescriptorsForBufferPositionsResult = [editor.getRootScopeDescriptor()];
    const exact = mock.method(
      editor,
      "getScopeDescriptorsForBufferPositions",
      async () => getScopeDescriptorsForBufferPositionsResult,
    );
    const settle = mock.method(editor, "whenGrammarSettled", () => {});
    try {
      assert.deepEqual(await registry.lint({ editor }), {
        status: "completed",
        reason: null,
        providers: [],
      });
      assert.equal(exact.mock.callCount(), 1);
      assert.equal(settle.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  it("cancels a pending scope lookup before invoking any provider", async () => {
    const editor = await lumine.workspace.open();
    linter.grammarScopes = ["meta.embedded.test"];
    let resolve;
    const getScopeDescriptorsForBufferPositionsResult = new Promise((done) => (resolve = done));
    const exact = mock.method(
      editor,
      "getScopeDescriptorsForBufferPositions",
      () => getScopeDescriptorsForBufferPositionsResult,
    );
    const settle = mock.method(editor, "whenGrammarSettled", () => {});
    const controller = new AbortController();
    try {
      const pass = registry.lint({ editor, signal: controller.signal });
      controller.abort();
      assert.equal((await pass).status, "cancelled");
      assert.equal(exact.mock.calls.at(-1).arguments[1].signal.aborted, true);
      resolve([{ getScopesArray: () => ["meta.embedded.test"] }]);
      await Promise.resolve();
      assert.deepEqual(linted, []);
      assert.equal(settle.mock.callCount(), 0);
    } finally {
      editor.destroy();
    }
  });

  it("rechecks exact scopes if the cursor moves while provider readiness is pending", async () => {
    const editor = await lumine.workspace.open();
    editor.setText("first\nsecond");
    editor.setCursorBufferPosition([0, 0]);
    linter.grammarScopes = ["meta.embedded.test"];
    const exact = mock.method(
      editor,
      "getScopeDescriptorsForBufferPositions",
      async ([position]) => [
        { getScopesArray: () => (position.row === 0 ? ["meta.embedded.test"] : ["text.plain"]) },
      ],
    );
    let resolve;
    const whenGrammarSettledResult = new Promise((done) => (resolve = done));
    const settle = mock.method(editor, "whenGrammarSettled", () => whenGrammarSettledResult);
    try {
      const pass = registry.lint({ editor });
      await conditionPromise(() => settle.mock.callCount() > 0);
      editor.setCursorBufferPosition([1, 0]);
      resolve(true);
      assert.deepEqual((await pass).providers, []);
      assert.deepEqual(linted, []);
      assert.equal(exact.mock.callCount(), 2);
    } finally {
      editor.destroy();
    }
  });

  it("still skips a path the ignore glob matches", async () => {
    const editor = await lumine.workspace.open(__filename);
    mock.method(require("../../lib/helpers"), "matchesIgnoreGlob", () => true);

    await registry.lint({ editor });

    assert.deepEqual(linted, []);
    editor.destroy();
  });

  it("does not consult repository ignore rules for an opened path", async () => {
    const editor = await lumine.workspace.open(__filename);
    const repositoryForPathResult = Promise.resolve({ isPathIgnored: () => true });
    const repositoryForPath = mock.method(
      lumine.project,
      "repositoryForPath",
      () => repositoryForPathResult,
    );

    await registry.lint({ editor });

    assert.deepEqual(linted, [editor]);
    assert.equal(repositoryForPath.mock.callCount(), 0);
    editor.destroy();
  });

  it("keeps concurrent file results for different buffers", async () => {
    const first = await lumine.workspace.open();
    const second = await lumine.workspace.open();
    let resolveFirst;
    let resolveSecond;
    const received = [];
    registry.onDidUpdateMessages(({ messages }) => received.push(...messages));
    linter.lint = (editor) =>
      new Promise((resolve) => {
        if (editor === first) resolveFirst = resolve;
        if (editor === second) resolveSecond = resolve;
      });

    const firstRun = registry.lint({ editor: first });
    const secondRun = registry.lint({ editor: second });
    await conditionPromise(() => resolveFirst && resolveSecond);
    resolveSecond([messageFor(second, "second")]);
    await secondRun;
    resolveFirst([messageFor(first, "first")]);
    await firstRun;

    assert.deepEqual(received.map((message) => message.excerpt).sort(), ["first", "second"]);
    first.destroy();
    second.destroy();
  });

  it("drops an older result as soon as a newer run starts for its buffer", async () => {
    const editor = await lumine.workspace.open();
    const resolvers = [];
    const received = [];
    registry.onDidUpdateMessages(({ messages }) => received.push(...messages));
    linter.lint = () => new Promise((resolve) => resolvers.push(resolve));

    const oldRun = registry.lint({ editor });
    await conditionPromise(() => resolvers.length === 1);
    const newRun = registry.lint({ editor });
    await conditionPromise(() => resolvers.length === 2);
    resolvers[0]([messageFor(editor, "old")]);
    await oldRun;
    resolvers[1]([messageFor(editor, "new")]);
    await newRun;

    assert.deepEqual(
      received.map((message) => message.excerpt),
      ["new"],
    );
    editor.destroy();
  });

  it("drops a run from an earlier registration of the same provider object", async () => {
    const editor = await lumine.workspace.open();
    const resolvers = [];
    const received = [];
    const started = [];
    registry.onDidUpdateMessages(({ messages }) => received.push(...messages));
    registry.onDidBeginLinting(({ number }) => started.push(number));
    linter.lint = () => new Promise((resolve) => resolvers.push(resolve));

    const oldRun = registry.lint({ editor });
    await conditionPromise(() => resolvers.length === 1);
    registry.deleteLinter(linter);
    registry.addLinter(linter);
    const newRun = registry.lint({ editor });
    await conditionPromise(() => resolvers.length === 2);
    resolvers[1]([messageFor(editor, "new generation")]);
    await newRun;
    resolvers[0]([messageFor(editor, "old generation")]);
    await oldRun;

    assert.deepEqual(
      received.map((entry) => entry.excerpt),
      ["new generation"],
    );
    assert.ok(started[1] > started[0]);
    editor.destroy();
  });

  it("does not reset requests when a registered provider is added again", async () => {
    const editor = await lumine.workspace.open();
    const resolvers = [];
    const received = [];
    registry.onDidUpdateMessages(({ messages }) => received.push(...messages));
    linter.lint = () => new Promise((resolve) => resolvers.push(resolve));

    const oldRun = registry.lint({ editor });
    await conditionPromise(() => resolvers.length === 1);
    registry.addLinter(linter);
    const newRun = registry.lint({ editor });
    await conditionPromise(() => resolvers.length === 2);
    resolvers[1]([messageFor(editor, "new")]);
    await newRun;
    resolvers[0]([messageFor(editor, "old")]);
    await oldRun;

    assert.deepEqual(
      received.map((entry) => entry.excerpt),
      ["new"],
    );
    editor.destroy();
  });
});
