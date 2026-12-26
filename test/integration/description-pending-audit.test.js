const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
describe("Linter pending diagnostic description", () => {
  let helpers, elements, finishes;
  beforeEach(async () => {
    await lumine.packages.activatePackage("linter");
    helpers = require("../../lib/helpers");
    elements = [];
    finishes = [];
  });
  afterEach(async () => {
    for (const finish of finishes) finish("controlled detail");
    for (const element of elements) element.remove();
    await lumine.packages.deactivatePackage("linter");
  });
  it("shares one pending resolver across two actual hover surfaces", async () => {
    const description = mock.fn(
      () =>
        new Promise((resolve) => {
          finishes.push(resolve);
        }),
    );
    const message = {
      severity: "warning",
      excerpt: "Controlled",
      linterName: "controlled",
      description,
    };
    const { buildElement } = require("../../lib/context-help-provider");
    for (let index = 0; index < 2; index++) {
      const element = buildElement([message]);
      elements.push(element);
      globalThis.attachToDOM(element);
    }
    for (let turn = 0; turn < 8; turn++) await Promise.resolve();
    assert.equal(description.mock.callCount(), 1);
    for (const finish of finishes) finish("controlled detail");
    for (let turn = 0; turn < 12; turn++) await Promise.resolve();
    for (const element of elements)
      assert.equal(element.querySelector(".linter-hover-detail").textContent, "controlled detail");
    assert.equal(helpers.getDescription(message), "controlled detail");
  });
});
