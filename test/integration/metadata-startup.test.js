const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

describe("the diagnostic metadata bootstrap", () => {
  it("loads without message normalization, marker rendering or lint execution", () => {
    const isolatedModule = { exports: {} };
    vm.runInNewContext(
      fs.readFileSync(path.join(specDirectory, "../lib/message-metadata.js"), "utf8"),
      {
        module: isolatedModule,
        process,
        console,
        require: (request) => {
          throw new Error(`Unexpected metadata dependency: ${request}`);
        },
      },
    );
    const metadata = isolatedModule.exports;
    assert.equal(metadata.getMarkerInvalidation({}), "touch");
    assert.equal(metadata.getDescription({ description: "detail" }), "detail");
    assert.equal(metadata.getMessageFile({ location: { file: "/file.py" } }), "/file.py");
  });

  it("shares description and marker policy identities with the message helpers", async () => {
    const metadata = require("../../lib/message-metadata");
    const helpers = require("../../lib/helpers");
    for (const name of [
      "getDescription",
      "resolveDescription",
      "getMarkerInvalidation",
      "normalizePath",
    ])
      assert.equal(metadata[name], helpers[name]);
    const message = {
      excerpt: "issue",
      severity: "error",
      location: {
        file: "/file.py",
        position: [
          [0, 0],
          [0, 1],
        ],
      },
      description: mock.fn(async () => "detail"),
    };
    helpers.normalizeMessages("spec", [message], { markerInvalidation: "never" });
    assert.equal(metadata.getMarkerInvalidation(message), "never");
    await metadata.resolveDescription(message);
    assert.equal(helpers.getDescription(message), "detail");
    assert.equal(helpers.hasLazyDescription(message), false);
  });
});
