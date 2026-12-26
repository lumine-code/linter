const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("path");

describe("linter provider message state", () => {
  let instance;
  let editor;
  let renders;

  const filePath = path.join(specDirectory, "provider-state.py");
  const otherPath = path.join(specDirectory, "provider-state-other.py");
  const message = (excerpt, file = filePath, overrides = {}) => ({
    severity: "warning",
    excerpt,
    location: {
      file,
      position: [
        [0, 0],
        [0, 1],
      ],
    },
    ...overrides,
  });
  const classic = (overrides = {}) => ({
    name: "classic-state-spec",
    scope: "file",
    lintsOnChange: false,
    grammarScopes: ["*"],
    lint: () => [],
    ...overrides,
  });
  const visibleExcerpts = () =>
    instance.registryMessages.messages.map((entry) => entry.excerpt).sort();
  const createInstance = () => {
    // Reacquire the constructor for the current module generation. These specs
    // construct the hub directly and never activate or unload the package.
    const Linter = require("../../lib/linter-main");
    instance = new Linter();
    instance.registryMessagesInit();
    instance.setUIRenderCallback((difference) => renders.push(difference));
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
    lumine.config.set("linter.disabledProviders", []);
    renders = [];
    editor = lumine.workspace.buildTextEditor();
    editor.setText("word\n");
    createInstance();
  });

  afterEach(() => {
    instance.dispose();
    editor.destroy();
    lumine.config.unset("linter.disabledProviders");
  });

  it("immediately removes a disabled indie's messages from every hub consumer", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    const other = instance.addIndie({ name: "other-state-spec" });
    delegate.setMessages(filePath, [message("muted")]);
    other.setMessages(otherPath, [message("unaffected", otherPath)]);

    // A config edit must have the same effect as the provider picker.
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    assert.deepEqual(visibleExcerpts(), ["unaffected"]);
    assert.deepEqual(
      renders[renders.length - 1].removed.map((entry) => entry.excerpt),
      ["muted"],
    );
    assert.deepEqual(
      delegate.getMessages().map((entry) => entry.excerpt),
      ["muted"],
    );
  });

  it("keeps indie updates cached while muted and restores the latest complete snapshot", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    delegate.setMessages(filePath, [message("old")]);
    lumine.config.set("linter.disabledProviders", [delegate.name]);
    const renderCount = renders.length;

    delegate.setMessages(filePath, [message("new")]);
    delegate.setMessages(otherPath, [message("other", otherPath)]);

    assert.deepEqual(visibleExcerpts(), []);
    assert.equal(renders.length, renderCount);
    assert.deepEqual(
      delegate
        .getMessages()
        .map((entry) => entry.excerpt)
        .sort(),
      ["new", "other"],
    );

    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), ["new", "other"]);
    assert.deepEqual(renders[renders.length - 1].added.map((entry) => entry.excerpt).sort(), [
      "new",
      "other",
    ]);
  });

  it("honors the saved disabled state before an indie first registers or publishes", () => {
    instance.dispose();
    lumine.config.set("linter.disabledProviders", ["indie-state-spec"]);
    createInstance();
    const delegate = instance.addIndie({ name: "indie-state-spec" });

    delegate.setMessages(filePath, [message("initially muted")]);

    assert.deepEqual(visibleExcerpts(), []);
    assert.deepEqual(renders, []);
    assert.deepEqual(
      delegate.getMessages().map((entry) => entry.excerpt),
      ["initially muted"],
    );

    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), ["initially muted"]);
  });

  it("retains full-snapshot replacements without showing their project-view request while muted", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    const showProjectView = mock.fn();
    instance.setUIProjectViewCallback(showProjectView);
    delegate.setMessages(filePath, [message("obsolete")]);
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    delegate.setAllMessages([message("replacement", otherPath)], { showProjectView: true });

    assert.deepEqual(visibleExcerpts(), []);
    assert.equal(showProjectView.mock.callCount(), 0);
    assert.deepEqual(
      delegate.getMessages().map((entry) => entry.excerpt),
      ["replacement"],
    );

    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), ["replacement"]);
  });

  it("does not restore a file deleted from a muted indie's snapshot", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    delegate.setMessages(filePath, [message("deleted")]);
    delegate.setMessages(otherPath, [message("retained", otherPath)]);
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    delegate.deleteFilePath(filePath);
    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), ["retained"]);
  });

  it("does not restore messages cleared while an indie was muted", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    delegate.setMessages(filePath, [message("cleared")]);
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    delegate.clearMessages();
    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), []);
    assert.deepEqual(delegate.getMessages(), []);
  });

  it("applies deleteOnOpen to a muted project snapshot before restoring it", async () => {
    const openEditor = await lumine.workspace.open(filePath);
    const delegate = instance.addIndie({ name: "project-state-spec", deleteOnOpen: true });
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    delegate.setAllMessages([message("open file"), message("closed file", otherPath)]);
    assert.deepEqual(
      delegate.getMessages().map((entry) => entry.excerpt),
      ["closed file"],
    );
    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), ["closed file"]);
    openEditor.destroy();
  });

  it("checks each reported path once and retires project results after a rename", async () => {
    const openEditor = await lumine.workspace.open(filePath);
    try {
      instance.registryEditorsInit();
      const delegate = instance.addIndie({ name: "indexed-project", deleteOnOpen: true });
      const scan = mock.method(lumine.workspace, "getTextEditors");
      const lookup = mock.method(lumine.workspace, "getTextEditorsForPath");

      delegate.setAllMessages([
        message("first"),
        message("second"),
        message("closed file", otherPath),
      ]);
      assert.equal(lookup.mock.callCount(), 2);
      assert.deepEqual(visibleExcerpts(), ["closed file"]);
      lookup.mock.resetCalls();
      delegate.setMessages(filePath, [], { omittedCount: 7 });
      assert.equal(lookup.mock.callCount(), 1);
      assert.equal(delegate.getOmittedCount(), 0);
      assert.equal(scan.mock.callCount(), 0);

      openEditor.getBuffer().setPath(otherPath);
      assert.deepEqual(visibleExcerpts(), []);
      assert.deepEqual(delegate.getMessages(), []);
    } finally {
      openEditor.destroy();
    }
  });

  it("does not restore a disposed indie when its provider name is enabled again", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    delegate.setMessages(filePath, [message("disposed")]);
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    delegate.dispose();
    lumine.config.set("linter.disabledProviders", []);

    assert.deepEqual(visibleExcerpts(), []);
    assert.deepEqual(instance.registryIndie.getProviders(), []);
  });

  it("uses the indie provider's name even when messages override their display source", () => {
    const delegate = instance.addIndie({ name: "indie-state-spec" });
    delegate.setMessages(filePath, [
      message("diagnostic", filePath, { linterName: "display-source" }),
    ]);
    lumine.config.set("linter.disabledProviders", [delegate.name]);

    assert.deepEqual(visibleExcerpts(), []);

    lumine.config.set("linter.disabledProviders", ["display-source"]);

    assert.deepEqual(visibleExcerpts(), ["diagnostic"]);
    assert.equal(instance.registryMessages.messages[0].linterName, "display-source");
  });

  it("mutes every same-name indie while keeping their snapshots and lifetimes independent", () => {
    const first = instance.addIndie({ name: "shared-state-spec" });
    const second = instance.addIndie({ name: "shared-state-spec" });
    first.setMessages(filePath, [message("first")]);
    second.setMessages(otherPath, [message("second", otherPath)]);
    assert.deepEqual(visibleExcerpts(), ["first", "second"]);

    lumine.config.set("linter.disabledProviders", [first.name]);
    first.setMessages(filePath, [message("first latest")]);
    second.setMessages(otherPath, [message("second latest", otherPath)]);
    assert.deepEqual(visibleExcerpts(), []);

    lumine.config.set("linter.disabledProviders", []);
    assert.deepEqual(visibleExcerpts(), ["first latest", "second latest"]);

    first.dispose();
    assert.deepEqual(visibleExcerpts(), ["second latest"]);
  });

  it("clears a classic provider immediately and rejects its in-flight result after disabling", async () => {
    const provider = classic({
      lint: () => [message("published", filePath, { linterName: "classic-display-source" })],
    });
    instance.addLinter(provider);
    await instance.registryLinters.lint({ editor });
    assert.deepEqual(visibleExcerpts(), ["published"]);
    let resolveLint;
    provider.lint = () => new Promise((resolve) => (resolveLint = resolve));
    const pending = instance.registryLinters.lint({ editor });
    await conditionPromise(() => typeof resolveLint === "function");

    lumine.config.set("linter.disabledProviders", [provider.name]);
    assert.deepEqual(visibleExcerpts(), []);
    resolveLint([message("pending", filePath, { linterName: "classic-display-source" })]);
    await pending;

    assert.deepEqual(visibleExcerpts(), []);
    assert.equal(
      renders.some((change) => change.added.some((entry) => entry.excerpt === "pending")),
      false,
    );
  });

  it("re-lints open editors when a classic provider is enabled from configuration", async () => {
    const openEditor = await lumine.workspace.open(filePath);
    let excerpt = "first run";
    const provider = classic({ lint: () => [message(excerpt)] });
    instance.addLinter(provider);
    await instance.registryLinters.lint({ editor: openEditor });
    lumine.config.set("linter.disabledProviders", [provider.name]);
    excerpt = "fresh run";

    lumine.config.set("linter.disabledProviders", []);
    await flushMicrotasks();

    assert.deepEqual(visibleExcerpts(), ["fresh run"]);
    openEditor.destroy();
  });

  it("does not accept an old classic run after disabling and re-enabling its provider", async () => {
    const openEditor = await lumine.workspace.open(filePath);
    let resolveOld;
    const provider = classic({
      lint: () => new Promise((resolve) => (resolveOld = resolve)),
    });
    instance.addLinter(provider);
    const oldRun = instance.registryLinters.lint({ editor: openEditor });
    await conditionPromise(() => typeof resolveOld === "function");
    lumine.config.set("linter.disabledProviders", [provider.name]);
    provider.lint = () => [message("new generation")];
    lumine.config.set("linter.disabledProviders", []);
    await flushMicrotasks();

    resolveOld([message("old generation")]);
    await oldRun;

    assert.deepEqual(visibleExcerpts(), ["new generation"]);
    openEditor.destroy();
  });

  it("keeps a paused document paused when its classic provider is enabled", async () => {
    const openEditor = await lumine.workspace.open(filePath);
    instance.registryEditorsInit();
    instance.registryEditors.disableTextEditorBuffer(openEditor);
    const result = [message("paused")];
    const lint = mock.fn(() => result);
    const provider = classic({ lint });
    instance.addLinter(provider);
    lumine.config.set("linter.disabledProviders", [provider.name]);

    lumine.config.set("linter.disabledProviders", []);
    await flushMicrotasks();

    assert.equal(lint.mock.callCount(), 0);
    assert.deepEqual(visibleExcerpts(), []);
    openEditor.destroy();
  });
});
