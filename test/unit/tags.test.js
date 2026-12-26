const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Tags = require("../../lib/tags");

// The tag list is mirrored by the `.linter-tag-<tag>` rules in the stylesheet
// and by the LSP DiagnosticTag mapping in the ide bridge, so pin it.
describe("lib/tags", () => {
  it("mirrors LSP DiagnosticTag", () => {
    assert.deepEqual(Tags.TAGS, ["unnecessary", "deprecated"]);
    assert.deepEqual([...Tags.VALID_TAG], Tags.TAGS);
  });

  describe("normalizeTags", () => {
    it("keeps known tags in canonical order regardless of input order", () => {
      assert.deepEqual(Tags.normalizeTags(["deprecated", "unnecessary"]), [
        "unnecessary",
        "deprecated",
      ]);
      assert.deepEqual(Tags.normalizeTags(["unnecessary", "deprecated"]), [
        "unnecessary",
        "deprecated",
      ]);
    });

    it("removes duplicates", () => {
      assert.deepEqual(Tags.normalizeTags(["deprecated", "deprecated"]), ["deprecated"]);
    });

    it("drops unknown tags but keeps the known ones", () => {
      assert.deepEqual(Tags.normalizeTags(["bogus", "deprecated"]), ["deprecated"]);
    });

    it("returns null when nothing survives, so the field can be deleted", () => {
      assert.equal(Tags.normalizeTags(["bogus"]), null);
      assert.equal(Tags.normalizeTags([]), null);
    });

    it("returns null for anything that is not an array", () => {
      for (const value of ["deprecated", null, undefined, 0, {}]) {
        assert.equal(Tags.normalizeTags(value), null);
      }
    });
  });

  describe("listText", () => {
    it("renders the names as prose", () => {
      assert.equal(Tags.listText(), "'unnecessary' or 'deprecated'");
    });
  });
});
