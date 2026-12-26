const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

describe("linter registration validation startup", () => {
  it("validates synchronous providers without loading message or geometry runtimes", () => {
    const isolatedModule = { exports: {} };
    const warnings = [];
    vm.runInNewContext(
      fs.readFileSync(path.join(specDirectory, "../lib/message-metadata.js"), "utf8"),
      {
        module: isolatedModule,
        lumine: { notifications: { addWarning: (...args) => warnings.push(args) } },
        require: (request) => {
          throw new Error(`Unexpected registration dependency: ${request}`);
        },
      },
    );
    const validation = isolatedModule.exports.RegistrationValidation;
    assert.equal(validation.ui({ name: "UI", render() {} }), true);
    assert.equal(validation.indie({ name: "Indie", markerInvalidation: "never" }), true);
    assert.equal(
      validation.linter({
        name: "Provider",
        scope: "file",
        lintsOnChange: true,
        grammarScopes: ["source.js"],
        lint() {},
      }),
      true,
    );
    assert.equal(validation.indie({ name: "Invalid", markerInvalidation: "invalid" }), false);
    assert.equal(warnings.length, 1);
  });

  it("shares the existing public validation function identities", () => {
    const registration = require("../../lib/registration-validation");
    const validation = require("../../lib/validate");
    for (const name of ["ui", "linter", "indie"])
      assert.equal(registration[name], validation[name]);
  });
});
