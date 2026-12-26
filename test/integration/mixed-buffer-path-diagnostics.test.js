const { beforeEach, mock, describe, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

beforeEach(() => {
  for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"])
    mock.method(lumine.shell, method, async () => {});
  mock.method(lumine.application, "openWindow", async () => {});
});

describe("Diagnostics addressed by buffer and file", () => {
  let main, editor, file, scratch, provider, hub, uiLease;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    lumine.config.set("linter.lintOnOpen", false);
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mixed-diagnostics-")));
    file = path.join(scratch, "source.txt");
    fs.writeFileSync(file, "buffer file\n");
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("linter")).mainModule;
    editor = await lumine.workspace.open(file);
    provider = main.provideLinterRegistry()({ name: "Mixed Locations" });
    uiLease = main.consumeLinterUI({
      name: "Mixed Location Reader",
      attach: (value) => {
        hub = value;
      },
    });
  });

  afterEach(async () => {
    uiLease.dispose();
    provider.dispose();
    await lumine.packages.deactivatePackage("linter");
    for (const open of lumine.workspace.getTextEditors()) open.destroy();
    await lumine.fileWatchClient.settlePendingTeardown();
    const resolved = fs.realpathSync.native(scratch);
    const relative = path.relative(fs.realpathSync.native(os.tmpdir()), resolved);
    if (resolved !== scratch || !relative || relative.startsWith("..") || path.isAbsolute(relative))
      throw new Error("Refusing cleanup outside the owned diagnostic fixture");
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    lumine.config.unset("linter.lintOnOpen");
  });

  function bufferMessage() {
    return {
      severity: "warning",
      excerpt: "Buffer diagnostic",
      location: {
        buffer: editor.getBuffer(),
        position: [
          [0, 0],
          [0, 3],
        ],
      },
    };
  }

  function fileMessage() {
    return {
      severity: "error",
      excerpt: "File diagnostic",
      location: {
        file,
        position: [
          [0, 4],
          [0, 8],
        ],
      },
    };
  }

  it("shows both subjects in the active editor and the default MCP read", () => {
    provider.setMessages(file, [bufferMessage(), fileMessage()]);
    assert.equal(hub.getMessages().length, 2);
    assert.equal(main.provideMcpTools()[0].execute({ filePath: file }).messages.length, 2);
    assert.deepEqual(
      hub.getCurrentMessages().map((message) => message.excerpt),
      ["Buffer diagnostic", "File diagnostic"],
    );
    assert.equal(main.provideMcpTools()[0].execute().messages.length, 2);
    const help = main.provideContextHelp().getHelp(editor, [0, 5]);
    assert.notEqual(help, null);
    if (help) assert.ok(help.contents.render().textContent.includes("File diagnostic"));
  });

  it("keeps ordinary path-only diagnostics visible", () => {
    provider.setMessages(file, [fileMessage()]);
    assert.deepEqual(
      hub.getCurrentMessages().map((message) => message.excerpt),
      ["File diagnostic"],
    );
    assert.equal(main.provideMcpTools()[0].execute().messages.length, 1);
  });

  it("keeps buffer-only diagnostics visible", () => {
    provider.setMessages(file, [bufferMessage()]);
    assert.deepEqual(
      hub.getCurrentMessages().map((message) => message.excerpt),
      ["Buffer diagnostic"],
    );
    assert.equal(main.provideMcpTools()[0].execute().messages.length, 1);
  });

  it("updates and removes both location kinds through ordinary provider publications", () => {
    const direct = bufferMessage();
    const named = fileMessage();
    provider.setMessages(file, [direct]);
    provider.setMessages(file, [direct, named]);
    assert.equal(hub.getCurrentMessages().length, 2);
    provider.setMessages(file, [named]);
    assert.deepEqual(
      hub.getCurrentMessages().map((message) => message.excerpt),
      ["File diagnostic"],
    );
    assert.equal(main.provideContextHelp().getHelp(editor, [0, 1]), null);
    provider.setMessages(file, []);
    assert.deepEqual(hub.getCurrentMessages(), []);
    assert.equal(main.provideContextHelp().getHelp(editor, [0, 5]), null);
  });
});
