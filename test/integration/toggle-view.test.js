const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const ToggleView = require("../../lib/toggle-view");
const Linter = require("../../lib/linter-main");

describe("ToggleView", () => {
  let view;

  beforeEach(() => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    lumine.config.set("linter.disabledProviders", []);
    view = new ToggleView(["first", "second"]);
  });

  afterEach(() => {
    view?.dispose();
    view = null;
    lumine.config.unset("linter.disabledProviders");
  });

  it("toggles the selected provider through a staying primary action", async () => {
    view.show();
    await view.selectList.selectItemById("second");

    await view.selectList.confirmSelection();

    assert.deepEqual(lumine.config.get("linter.disabledProviders"), ["second"]);
    assert.equal(view.selectList.getSelectedItemId(), "second");
    assert.equal(view.selectListHost.isVisible(), true);
    assert.equal(view.selectList.supportsKeepOpen(), false);
    assert.ok(
      !view.selectList
        .getAvailableActions()
        .map(({ command }) => command)
        .includes("select-list:toggle-keep-open"),
    );
    await view.selectList.confirmSelection();
    assert.deepEqual(lumine.config.get("linter.disabledProviders"), []);
    assert.equal(view.selectListHost.isVisible(), true);
  });

  it("persists each transition without mutating the previously observed setting", () => {
    const before = lumine.config.get("linter.disabledProviders");
    view.toggle("first");
    const disabled = lumine.config.get("linter.disabledProviders");
    view.toggle("first");

    assert.deepEqual(before, []);
    assert.deepEqual(disabled, ["first"]);
    assert.deepEqual(lumine.config.get("linter.disabledProviders"), []);
  });

  it("updates its provider list while preserving the selected provider", async () => {
    view.show();
    await view.selectList.selectItemById("second");
    await view.setProviders(["first", "new server", "second"]);

    assert.deepEqual(view.selectList.getItems(), ["first", "new server", "second"]);
    assert.equal(view.selectList.getSelectedItemId(), "second");
  });

  it("disposes its subscriptions when the list is cancelled", () => {
    view.show();
    const dispose = mock.fn();
    view.onDidDispose(dispose);
    lumine.commands.dispatch(view.selectList.getElement(), "core:cancel");

    assert.equal(dispose.mock.callCount(), 1);
    assert.equal(view.subscriptions.disposed, true);
    view.dispose();
    assert.equal(dispose.mock.callCount(), 1);
  });
});

describe("shared provider list", () => {
  let instance;

  beforeEach(() => {
    lumine.config.setSchema("linter", {
      type: "object",
      properties: require("../../package.json").configSchema,
    });
    lumine.config.set("linter.lintOnOpen", false);
    lumine.config.set("linter.disabledProviders", []);
    globalThis.attachToDOM(lumine.workspace.getElement());
    instance = new Linter();
  });

  afterEach(() => instance.dispose());

  it("combines both registries and tracks registration while the picker is open", async () => {
    const classic = {
      name: "Classic",
      scope: "file",
      grammarScopes: ["*"],
      lintsOnChange: true,
      lint: () => [],
    };
    instance.addLinter(classic);
    const indie = instance.addIndie({ name: "Language Server" });
    instance.addIndie({ name: "Classic" });
    instance.commands.toggleLinter();
    const [view] = instance.toggleViews;
    await view.setProviders(instance.getProviderNames());
    assert.deepEqual(view.providers, ["Classic", "Language Server"]);

    const extra = instance.addIndie({ name: "Another Server" });
    assert.deepEqual(view.providers, ["Another Server", "Classic", "Language Server"]);
    indie.dispose();
    assert.deepEqual(view.providers, ["Another Server", "Classic"]);
    instance.deleteLinter(classic);
    assert.deepEqual(view.providers, ["Another Server", "Classic"]);
    extra.dispose();
    assert.deepEqual(view.providers, ["Classic"]);
    view.dispose();
    assert.equal(instance.toggleViews.size, 0);
  });
});
