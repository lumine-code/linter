const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const Severities = require("../../lib/severities");

// severities.js is the single source of truth the panel, the status bar, the
// marker layers and every severity sort read from, so these specs pin the
// invariants those call sites rely on rather than the literal contents.
describe("lib/severities", () => {
  it("mirrors the LSP DiagnosticSeverity scale", () => {
    assert.deepEqual(Severities.NAMES, ["error", "warning", "info", "hint"]);
    for (const severity of Severities.SEVERITIES) {
      assert.equal(severity.rank, severity.lsp - 1);
    }
  });

  it("orders the array by rank", () => {
    Severities.SEVERITIES.forEach((severity, index) => {
      assert.equal(severity.rank, index);
    });
  });

  it("gives every severity the fields its call sites read", () => {
    for (const severity of Severities.SEVERITIES) {
      assert.equal(typeof severity.name, "string");
      assert.equal(typeof severity.label, "string");
      assert.equal(typeof severity.icon, "string");
      assert.equal(typeof severity.textClass, "string");
      assert.equal(typeof severity.gutterDot, "boolean");
      assert.equal(typeof severity.hideWhenZero, "boolean");
    }
  });

  it("keeps hint the quiet tier", () => {
    const hint = Severities.get("hint");
    assert.equal(hint.gutterDot, false);
    assert.equal(hint.hideWhenZero, true);
    // Every louder tier keeps its dot and its permanent status tile.
    for (const severity of ["error", "warning", "info"]) {
      assert.equal(Severities.get(severity).gutterDot, true);
      assert.equal(Severities.get(severity).hideWhenZero, false);
    }
  });

  describe("isValid", () => {
    it("accepts exactly the model", () => {
      for (const name of Severities.NAMES) {
        assert.equal(Severities.isValid(name), true);
      }
    });

    it("rejects anything else", () => {
      for (const value of ["boom", "", null, undefined, 4, "Error"]) {
        assert.equal(Severities.isValid(value), false);
      }
    });
  });

  describe("get", () => {
    it("returns null rather than a fallback record", () => {
      assert.equal(Severities.get("boom"), null);
      assert.equal(Severities.get(undefined), null);
    });
  });

  describe("rankOf / compare", () => {
    it("ranks an unknown severity last", () => {
      assert.equal(Severities.rankOf("boom"), Severities.UNKNOWN_RANK);
      assert.ok(Severities.UNKNOWN_RANK > Severities.rankOf("hint"));
    });

    // The three severityOrder maps this module replaced produced NaN here, which
    // silently scrambled the panel and bubble sort order.
    it("is never NaN, whatever it is given", () => {
      const values = [...Severities.NAMES, "boom", "", null, undefined, 4];
      for (const a of values) {
        for (const b of values) {
          assert.equal(Number.isNaN(Severities.compare(a, b)), false);
        }
      }
    });

    it("sorts most severe first", () => {
      const sorted = ["hint", "boom", "error", "info", "warning"].sort(Severities.compare);
      assert.deepEqual(sorted, ["error", "warning", "info", "hint", "boom"]);
    });
  });

  describe("listText", () => {
    it("renders the names as prose", () => {
      assert.equal(Severities.listText(), "'error', 'warning', 'info' or 'hint'");
    });
  });
});
