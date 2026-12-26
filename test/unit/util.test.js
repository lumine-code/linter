const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { unique, debounce } = require("../../lib/util");

// The linter dropped its lodash dependency in favour of these two helpers.
// The Node test clock makes the debounce edges deterministic.
describe("lib/util", () => {
  describe("unique", () => {
    it("removes duplicates while preserving first-seen order", () => {
      assert.deepEqual(unique([3, 1, 3, 2, 1]), [3, 1, 2]);
      assert.deepEqual(unique([]), []);
    });
  });

  describe("debounce", () => {
    beforeEach((t) => t.mock.timers.enable({ apis: ["setTimeout"] }));
    it("invokes once on the trailing edge by default", (t) => {
      let calls = 0;
      const fn = debounce(() => calls++, 100);
      fn();
      fn();
      fn();
      assert.equal(calls, 0);
      t.mock.timers.tick(99);
      assert.equal(calls, 0);
      t.mock.timers.tick(1);
      assert.equal(calls, 1);
    });

    it("invokes on the leading edge, and again on trailing when re-called in the window", (t) => {
      let calls = 0;
      const fn = debounce(() => calls++, 100, { leading: true });
      fn();
      assert.equal(calls, 1); // leading edge fires synchronously
      fn(); // second call inside the window schedules a trailing invocation
      t.mock.timers.tick(100);
      assert.equal(calls, 2);
    });

    it("does not fire the trailing edge for a lone leading call", (t) => {
      let calls = 0;
      const fn = debounce(() => calls++, 100, { leading: true });
      fn();
      assert.equal(calls, 1);
      t.mock.timers.tick(100);
      assert.equal(calls, 1);
    });

    it("invokes with the latest arguments and receiver", (t) => {
      const seen = [];
      const fn = debounce(function (x) {
        seen.push([this.tag, x]);
      }, 100);
      fn.call({ tag: "a" }, 1);
      fn.call({ tag: "b" }, 2);
      t.mock.timers.tick(100);
      assert.deepEqual(seen, [["b", 2]]);
    });

    it("cancel() clears a pending trailing invocation", (t) => {
      let calls = 0;
      const fn = debounce(() => calls++, 100);
      fn();
      fn.cancel();
      t.mock.timers.tick(100);
      assert.equal(calls, 0);
    });
  });
});
