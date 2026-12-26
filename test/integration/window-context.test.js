const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("linter toggles in editor windows", () => {
  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;

    globalThis.attachToDOM(lumine.workspace.getElement());
    await lumine.packages.activatePackage("linter");
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("linter");
    await lumine.workspace.discardEditorWindows();
  });
  it("opens each provider chooser in its invoking document", async () => {
    const workspace = lumine.workspace;
    const first = await workspace.open();
    const extra = await workspace.openEditorWindow({ show: false });
    const second = workspace.buildTextEditor();
    extra.getEditorContainer().getActivePane().activateItem(second, { activatePane: true });
    await lumine.commands.dispatch(first.getElement(), "linter:toggle-linter");
    await lumine.commands.dispatch(second.getElement(), "linter:toggle-linter");
    const local = workspace
      .getMainWindow()
      .getElement()
      .querySelector(".toggle-view lumine-input-dialog")
      .getModel();
    const remote = extra.getElement().querySelector(".toggle-view lumine-input-dialog").getModel();
    assert.equal(remote.getElement().ownerDocument, extra.getDocument());
    await local.setQuery("local");
    await remote.setQuery("remote");
    assert.equal(local.getQuery(), "local");
    assert.equal(remote.getQuery(), "remote");
    await workspace.attachWindow(extra);
    assert.equal(remote.isDestroyed(), true);
  });
});
