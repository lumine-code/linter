const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const { TextBuffer } = require("lumine");

describe("buffer diagnostic paths across lint and MCP services", () => {
  let Main;
  let buffers;
  let editors;
  let disposables;
  let hub;
  let provider;
  const filePath = path.join(specDirectory, "buffer-diagnostic.py");
  const diagnostic = (buffer) => ({
    severity: "warning",
    excerpt: "fresh buffer diagnostic",
    location: {
      buffer,
      position: [
        [0, 0],
        [0, 1],
      ],
    },
  });
  const namedBuffer = () => {
    const buffer = new TextBuffer({ text: "word\n", filePath });
    buffers.push(buffer);
    return buffer;
  };
  const read = (args) => Main.provideMcpTools()[0].execute(args);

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
    buffers = [];
    editors = [];
    disposables = [
      Main.consumeLinterUI({
        name: "buffer-path-spec",
        attach: (value) => {
          hub = value;
        },
      }),
    ];
    provider = {
      name: "buffer-path-spec",
      scope: "file",
      grammarScopes: ["*"],
      lintsOnChange: false,
      lint: (editor) => [diagnostic(editor.getBuffer())],
    };
    disposables.push(Main.consumeLinter(provider));
  });

  afterEach(async () => {
    for (const disposable of disposables.reverse()) disposable.dispose();
    for (const editor of editors) if (!editor.isDestroyed()) editor.destroy();
    for (const buffer of buffers) if (!buffer.isDestroyed()) buffer.destroy();
    Main.deactivate();
    await Promise.allSettled(buffers.map((buffer) => buffer.fileWatchStartPromise));
  });

  it("returns freshly linted named-buffer diagnostics through an MCP filePath filter", async () => {
    const buffer = namedBuffer();
    assert.equal((await Main.provideLinterLint().lintBuffer(buffer)).status, "completed");
    const result = read({ filePath });
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0]?.file, filePath);
    assert.equal(result.messages[0]?.excerpt, "fresh buffer diagnostic");
    const message = hub.getMessages()[0];
    assert.equal(message.location.buffer, buffer);
    assert.equal(message.location.file, undefined);
    assert.equal(message.location.normalizedFile, hub.normalizePath(filePath));
  });

  it("keeps an explicit provider path authoritative over the buffer's own path", async () => {
    const buffer = namedBuffer();
    const explicit = path.join(specDirectory, "explicit-diagnostic.py");
    provider.lint = (editor) => {
      const message = diagnostic(editor.getBuffer());
      message.location.file = explicit;
      return [message];
    };
    assert.equal((await Main.provideLinterLint().lintBuffer(buffer)).status, "completed");
    assert.deepEqual(read({ filePath }).messages, []);
    const result = read({ filePath: explicit });
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0].file, explicit);
    assert.equal(hub.getMessages()[0].location.buffer, buffer);
    assert.equal(hub.getMessages()[0].location.file, explicit);
  });

  it("follows a renamed buffer without turning its inferred path into an explicit one", async () => {
    const buffer = namedBuffer();
    let message;
    provider.lint = (editor) => [(message ||= diagnostic(editor.getBuffer()))];
    assert.equal((await Main.provideLinterLint().lintBuffer(buffer)).status, "completed");
    const renamed = path.join(specDirectory, "renamed-diagnostic.py");
    buffer.setPath(renamed);
    assert.deepEqual(read({ filePath }).messages, []);
    assert.deepEqual(
      read({ filePath: renamed }).messages.map((entry) => entry.file),
      [renamed],
    );
    assert.equal((await Main.provideLinterLint().lintBuffer(buffer)).status, "completed");
    assert.equal(message.location.file, undefined);
    assert.equal(message.location.buffer, buffer);
    assert.equal(message.location.normalizedFile, hub.normalizePath(renamed));
    assert.deepEqual(read({ filePath }).messages, []);
    assert.deepEqual(
      read({ filePath: renamed }).messages.map((entry) => entry.file),
      [renamed],
    );
  });

  it("keeps unsaved editor diagnostics buffer-owned and without a made-up filename", async () => {
    const editor = await lumine.workspace.open();
    editors.push(editor);
    editor.setText("word");
    assert.equal((await Main.provideLinterLint().lintEditor(editor)).status, "completed");
    const message = hub.getMessages()[0];
    assert.equal(message.location.buffer, editor.getBuffer());
    assert.equal(message.location.file, undefined);
    assert.equal(message.location.normalizedFile, null);
    assert.equal(read({ scope: "project" }).messages[0].file, null);
    assert.deepEqual(read({ filePath }).messages, []);
  });
});
