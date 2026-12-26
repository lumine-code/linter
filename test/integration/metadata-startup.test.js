const { test, mock } = require("node:test");
const assert = require("node:assert/strict");

test("shares description and marker policy identities with the message helpers", async () => {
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

test("shares the existing public validation function identities", () => {
  const registration = require("../../lib/registration-validation");
  const validation = require("../../lib/validate");
  for (const name of ["ui", "linter", "indie"]) assert.equal(registration[name], validation[name]);
});
