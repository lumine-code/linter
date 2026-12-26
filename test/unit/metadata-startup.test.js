const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync(require.resolve("../../lib/message-metadata"), "utf8");

function loadIsolated(globals) {
  const isolatedModule = { exports: {} };
  vm.runInNewContext(source, {
    ...globals,
    module: isolatedModule,
    require(request) {
      throw new Error("Unexpected metadata dependency: " + request);
    },
  });
  return isolatedModule.exports;
}

test("loads diagnostic metadata without message normalization, marker rendering or lint execution", () => {
  const metadata = loadIsolated({ process, console });
  assert.equal(metadata.getMarkerInvalidation({}), "touch");
  assert.equal(metadata.getDescription({ description: "detail" }), "detail");
  assert.equal(metadata.getMessageFile({ location: { file: "/file.py" } }), "/file.py");
});

test("validates synchronous providers without loading message or geometry runtimes", () => {
  const warnings = [];
  const validation = loadIsolated({
    lumine: { notifications: { addWarning: (...args) => warnings.push(args) } },
  }).RegistrationValidation;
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
