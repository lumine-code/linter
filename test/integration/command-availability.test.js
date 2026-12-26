const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("file linter command availability", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
  });

  it("requires a captured document without initializing diagnostics registries", async () => {
    await lumine.packages.activatePackage("linter");
    globalThis.attachToDOM(lumine.workspace.getElement());
    const available = () =>
      lumine.commands.canDispatch(lumine.workspace.getElement(), "linter:toggle-current-file");
    assert.equal(available(), false);
    const editor = await lumine.workspace.open();
    assert.equal(available(), true);
    editor.destroy();
    assert.equal(available(), false);
    await lumine.packages.deactivatePackage("linter");
  });
});
