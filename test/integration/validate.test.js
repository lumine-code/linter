const { describe, beforeEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const Validate = require("../../lib/validate");

// Validate guards the shapes packages hand across the linter services. On a bad
// shape it returns false and raises a warning notification; a good shape returns
// true silently. Spy the notification so the invalid-case tests stay quiet.
describe("lib/validate", () => {
  beforeEach(() => {
    mock.method(lumine.notifications, "addWarning", () => {});
  });

  describe("linter", () => {
    const good = {
      name: "my-linter",
      scope: "file",
      lintsOnChange: true,
      grammarScopes: ["source.js"],
      lint() {},
    };

    it("accepts a well-formed provider", () => {
      assert.equal(Validate.linter(good), true);
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
    });

    it("rejects an invalid scope and warns", () => {
      assert.equal(Validate.linter({ ...good, scope: "nope" }), false);
      assert.notEqual(lumine.notifications.addWarning.mock.callCount(), 0);
    });
  });

  describe("ui", () => {
    const good = {
      name: "my-ui",
      render() {},
      didBeginLinting() {},
      didFinishLinting() {},
      dispose() {},
    };

    it("accepts a well-formed UI provider", () => {
      assert.equal(Validate.ui(good), true);
    });

    // Everything but the name is optional: a scrollbar overview wants `render`
    // and nothing else, and used to have to write three empty stubs to say so.
    it("accepts a UI that implements only what it uses", () => {
      assert.equal(Validate.ui({ name: "sparse", render() {} }), true);
      assert.equal(Validate.ui({ name: "silent" }), true);
    });

    it("rejects a member that is present but not callable", () => {
      assert.equal(Validate.ui({ name: "broken", render: "soon" }), false);
      assert.equal(Validate.ui({ name: "broken", attach: {} }), false);
    });

    it("still requires a name to put in a notification", () => {
      assert.equal(Validate.ui({ render() {} }), false);
    });
  });

  describe("indie", () => {
    it("requires a name", () => {
      assert.equal(Validate.indie({ name: "my-indie" }), true);
      assert.equal(Validate.indie({}), false);
    });

    it("accepts only the documented marker invalidation strategies", () => {
      assert.equal(Validate.indie({ name: "my-indie", markerInvalidation: "touch" }), true);
      assert.equal(Validate.indie({ name: "my-indie", markerInvalidation: "never" }), true);
      assert.equal(Validate.indie({ name: "my-indie", markerInvalidation: "inside" }), false);
    });
  });

  describe("messages", () => {
    const good = {
      severity: "warning",
      excerpt: "something",
      location: {
        file: "/a.js",
        position: [
          [0, 0],
          [0, 1],
        ],
      },
    };

    it("accepts structured source, zero code and local or URI related locations", () => {
      const entry = {
        ...good,
        code: 0,
        source: "compiler",
        relatedInformation: [
          {
            message: "Defined here",
            location: {
              file: "/related.dat",
              position: [
                [0, 0],
                [0, 3],
              ],
            },
          },
          { message: "Unavailable source", uri: "untitled:other.dat" },
        ],
      };
      assert.equal(Validate.messages("spec", [entry]), true);
      assert.equal(
        Validate.messages("spec", [{ ...entry, code: "G310", relatedInformation: [] }]),
        true,
      );
    });

    it("rejects nonprimitive codes and sources, including nonfinite numbers", () => {
      for (const code of [null, {}, [], true, NaN, Infinity]) {
        assert.equal(Validate.messages("spec", [{ ...good, code }]), false);
      }
      for (const source of [null, {}, [], true, 0]) {
        assert.equal(Validate.messages("spec", [{ ...good, source }]), false);
      }
    });

    it("requires a message and exactly one related location representation", () => {
      const location = {
        file: "/related.dat",
        position: [
          [0, 0],
          [0, 1],
        ],
      };
      for (const relatedInformation of [
        null,
        {},
        "source",
        [null],
        [{}],
        [{ message: 42, location }],
        [{ message: "Missing destination" }],
        [{ message: "Both", location, uri: "untitled:other" }],
        [{ message: "Empty URI", uri: "" }],
      ]) {
        assert.doesNotThrow(() => Validate.messages("spec", [{ ...good, relatedInformation }]));
        assert.equal(Validate.messages("spec", [{ ...good, relatedInformation }]), false);
      }
    });

    it("rejects malformed or nonfinite related coordinates without throwing", () => {
      const sparsePoint = [0];
      sparsePoint.length = 2;
      for (const position of [
        null,
        {},
        [],
        [[0, 0]],
        [[0, 0], [0]],
        [[0, 0], sparsePoint],
        [
          [-1, 0],
          [0, 1],
        ],
        [
          [0, 0],
          [Infinity, 1],
        ],
        [
          [0, 0],
          [NaN, 1],
        ],
        [
          [0, "0"],
          [0, 1],
        ],
      ]) {
        const entry = {
          ...good,
          relatedInformation: [
            { message: "Related", location: { file: "/related.dat", position } },
          ],
        };
        assert.doesNotThrow(() => Validate.messages("spec", [entry]));
        assert.equal(Validate.messages("spec", [entry]), false);
      }
    });

    it("shares parsed related ranges with normalization without mutating validation input", () => {
      const { Range } = require("lumine");
      const { normalizeMessages } = require("../../lib/helpers");
      const position = [
        [2, 3],
        [2, 7],
      ];
      const entry = {
        ...good,
        location: { ...good.location },
        relatedInformation: [{ message: "Related", location: { file: "/related.dat", position } }],
      };
      const cache = new WeakMap();
      assert.equal(Validate.messages("spec", [entry], cache), true);
      assert.equal(entry.relatedInformation[0].location.position, position);
      const parsed = cache.get(position);
      assert.equal(parsed instanceof Range, true);
      normalizeMessages("spec", [entry], { positionCache: cache });
      assert.equal(entry.relatedInformation[0].location.position, parsed);
    });

    it("declines related proxies and throwing getters without an unhandled exception", () => {
      const prototype = mock.fn(() => {
        throw new Error("Do not inspect");
      });
      const proxy = new Proxy(
        { message: "Related", uri: "untitled:other" },
        { getPrototypeOf: prototype },
      );
      assert.equal(Validate.messages("spec", [{ ...good, relatedInformation: [proxy] }]), false);
      assert.equal(prototype.mock.callCount(), 0);
      const related = {};
      Object.defineProperty(related, "message", {
        get() {
          throw new Error("Provider failed");
        },
      });
      assert.doesNotThrow(() =>
        Validate.messages("spec", [{ ...good, relatedInformation: [related] }]),
      );
      assert.equal(Validate.messages("spec", [{ ...good, relatedInformation: [related] }]), false);
    });

    it("accepts a valid message array", () => {
      assert.equal(Validate.messages("my-linter", [good]), true);
    });

    it("rejects missing or primitive message entries without throwing", () => {
      for (const entry of [null, undefined, 1, "message", true, [], () => {}]) {
        assert.doesNotThrow(() => Validate.messages("spec", [entry]));
        assert.equal(Validate.messages("spec", [entry]), false);
      }
      const sparse = new Array(2);
      assert.doesNotThrow(() => Validate.messages("spec", sparse));
      assert.equal(Validate.messages("spec", sparse), false);
    });

    it("rejects proxy batches and proxy entries before inspecting provider traps", () => {
      const trap = mock.fn(() => {
        throw new Error("Do not inspect provider proxy");
      });
      const batch = new Proxy([good], { get: trap });
      const entry = new Proxy(good, { get: trap });
      assert.doesNotThrow(() => Validate.messages("spec", batch));
      assert.equal(Validate.messages("spec", batch), false);
      assert.doesNotThrow(() => Validate.messages("spec", [entry]));
      assert.equal(Validate.messages("spec", [entry]), false);
      assert.equal(trap.mock.callCount(), 0);
      for (const target of [[good], good]) {
        const revoked = Proxy.revocable(target, {});
        revoked.revoke();
        const result = Array.isArray(target) ? revoked.proxy : [revoked.proxy];
        assert.doesNotThrow(() => Validate.messages("spec", result));
        assert.equal(Validate.messages("spec", result), false);
      }
    });

    it("validates array entries without trusting an overridden iterator or throwing index getter", () => {
      const disguised = [null];
      disguised[Symbol.iterator] = function* () {
        yield good;
      };
      assert.equal(Validate.messages("spec", disguised), false);
      const unreadable = [good];
      Object.defineProperty(unreadable, "0", {
        get() {
          throw new Error("Cannot read result");
        },
      });
      assert.doesNotThrow(() => Validate.messages("spec", unreadable));
      assert.equal(Validate.messages("spec", unreadable), false);
      for (const field of ["relatedInformation", "solutions", "tags"]) {
        const disguisedMetadata = [null];
        disguisedMetadata[Symbol.iterator] = function* () {};
        assert.equal(Validate.messages("spec", [{ ...good, [field]: disguisedMetadata }]), false);
      }
    });

    it("contains throwing getters on every diagnostic field", () => {
      for (const field of [
        "reference",
        "location",
        "severity",
        "excerpt",
        "code",
        "source",
        "relatedInformation",
        "solutions",
        "tags",
        "url",
        "icon",
        "description",
        "linterName",
      ]) {
        const entry = { ...good };
        Object.defineProperty(entry, field, {
          get() {
            throw new Error(`Cannot read ${field}`);
          },
        });
        assert.doesNotThrow(() => Validate.messages("spec", [entry]));
        assert.equal(Validate.messages("spec", [entry]), false);
      }
    });

    it("contains nested location, reference and coordinate access failures", () => {
      const throwing = (field, source) =>
        Object.defineProperty({ ...source }, field, {
          get() {
            throw new Error(`Cannot read ${field}`);
          },
        });
      for (const entry of [
        { ...good, location: throwing("file", good.location) },
        { ...good, location: throwing("buffer", good.location) },
        { ...good, location: throwing("position", good.location) },
        { ...good, location: { ...good.location, position: throwing("start", { end: [0, 1] }) } },
        {
          ...good,
          location: { ...good.location, position: [throwing("row", { column: 0 }), [0, 1]] },
        },
        { ...good, reference: throwing("position", { file: "/reference.js" }) },
        { ...good, reference: { file: "/reference.js", position: throwing("column", { row: 0 }) } },
      ]) {
        assert.doesNotThrow(() => Validate.messages("spec", [entry]));
        assert.equal(Validate.messages("spec", [entry]), false);
      }
    });

    it("rejects malformed primary ranges without parsing missing coordinates as zero", () => {
      for (const position of [
        null,
        {},
        [],
        [[0, 0]],
        [[0], [0, 1]],
        [
          [0, 0],
          [0, "1"],
        ],
        [
          [-1, 0],
          [0, 1],
        ],
        [
          [0, 0],
          [NaN, 1],
        ],
      ]) {
        const entry = { ...good, location: { ...good.location, position } };
        assert.doesNotThrow(() => Validate.messages("spec", [entry]));
        assert.equal(Validate.messages("spec", [entry]), false);
      }
      assert.equal(
        Validate.messages("spec", [
          {
            ...good,
            location: {
              ...good.location,
              position: [
                [0, 0],
                [0, Infinity],
              ],
            },
          },
        ]),
        true,
      );
    });

    it("rejects malformed solution and reference shapes before normalization", () => {
      for (const solutions of [
        null,
        {},
        [null],
        [{}],
        [{ position: good.location.position }],
        [{ position: [], replaceWith: "fixed" }],
      ]) {
        const entry = { ...good, solutions };
        assert.doesNotThrow(() => Validate.messages("spec", [entry]));
        assert.equal(Validate.messages("spec", [entry]), false);
      }
      for (const reference of [null, [], {}, { file: "/other", position: [0] }]) {
        assert.doesNotThrow(() => Validate.messages("spec", [{ ...good, reference }]));
        assert.equal(Validate.messages("spec", [{ ...good, reference }]), false);
      }
      assert.equal(
        Validate.messages("spec", [
          { ...good, solutions: [{ position: good.location.position, replaceWith: "fixed" }] },
        ]),
        true,
      );
    });

    it("warns once for a batch and lists each malformed field once", () => {
      const entries = [null, null, { ...good, excerpt: 1 }, { ...good, excerpt: 2 }];
      assert.equal(Validate.messages("spec", entries), false);
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
      const detail = lumine.notifications.addWarning.mock.calls.at(-1).arguments[1].detail;
      assert.equal(detail.match(/Message must be an object/g).length, 1);
      assert.equal(detail.match(/Message.excerpt must be a string/g).length, 1);
    });

    it("rejects a non-array result", () => {
      assert.equal(Validate.messages("my-linter", null), false);
    });

    it("rejects an invalid severity", () => {
      assert.equal(Validate.messages("my-linter", [{ ...good, severity: "boom" }]), false);
    });

    // A buffer that has never been saved has no path, so a message about one
    // names the buffer instead. One of the two is required; neither is not.
    it("accepts a message located by buffer instead of by file", () => {
      const buffer = { id: 7 };
      const message = { ...good, location: { buffer, position: good.location.position } };

      assert.equal(Validate.messages("my-linter", [message]), true);
      assert.equal(lumine.notifications.addWarning.mock.callCount(), 0);
    });

    it("rejects a message located by neither", () => {
      const message = { ...good, location: { position: good.location.position } };

      assert.equal(Validate.messages("my-linter", [message]), false);
      const [, options] = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
      assert.ok(options.detail.includes("file or a buffer"));
    });

    it("still rejects a message with no position", () => {
      const message = { ...good, location: { buffer: { id: 7 } } };

      assert.equal(Validate.messages("my-linter", [message]), false);
    });

    it("accepts every severity of the model", () => {
      for (const severity of ["error", "warning", "info", "hint"]) {
        assert.equal(Validate.messages("my-linter", [{ ...good, severity }]), true);
      }
    });

    it("names every severity when rejecting one", () => {
      Validate.messages("my-linter", [{ ...good, severity: "boom" }]);
      const [, options] = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
      assert.ok(options.detail.includes("'error', 'warning', 'info' or 'hint'"));
    });

    // Tags are optional, and no provider outside the LSP bridge sets them, so
    // the absent case is the one that must never regress.
    it("accepts a message with no tags", () => {
      assert.equal(Validate.messages("my-linter", [good]), true);
      assert.equal("tags" in good, false);
    });

    it("accepts an empty tag array", () => {
      assert.equal(Validate.messages("my-linter", [{ ...good, tags: [] }]), true);
    });

    it("accepts known tags in any order", () => {
      assert.equal(
        Validate.messages("my-linter", [{ ...good, tags: ["deprecated", "unnecessary"] }]),
        true,
      );
    });

    it("rejects tags that are not an array", () => {
      assert.equal(Validate.messages("my-linter", [{ ...good, tags: "deprecated" }]), false);
    });

    it("rejects an unknown tag", () => {
      assert.equal(Validate.messages("my-linter", [{ ...good, tags: ["bogus"] }]), false);
    });

    it("rejects a message with no excerpt", () => {
      const { excerpt: _excerpt, ...withoutExcerpt } = good;
      assert.equal(Validate.messages("my-linter", [withoutExcerpt]), false);
    });

    it("shares parsed positions with normalization without mutating validation inputs", () => {
      const { Range, Point } = require("lumine");
      const { normalizeMessages } = require("../../lib/helpers");
      const sourceRange = [
        [0, 2],
        [0, 5],
      ];
      const sourcePoint = [3, 7];
      const diagnostic = {
        severity: "warning",
        excerpt: "shared positions",
        location: { file: "/positions.js", position: sourceRange },
        reference: { file: "/log.txt", position: sourcePoint },
      };
      const positionCache = new WeakMap();
      mock.method(Range, "fromObject");

      assert.equal(Validate.messages("spec", [diagnostic], positionCache), true);
      assert.equal(diagnostic.location.position, sourceRange);
      assert.equal(diagnostic.reference.position, sourcePoint);
      normalizeMessages("spec", [diagnostic], { positionCache });

      assert.equal(Range.fromObject.mock.callCount(), 1);
      assert.equal(diagnostic.location.position instanceof Range, true);
      assert.equal(diagnostic.reference.position instanceof Point, true);
      assert.equal(diagnostic.location.position.start.column, 2);
      assert.equal(diagnostic.reference.position.row, 3);
    });

    it("keeps range and point interpretations separate when a source object is shared", () => {
      const { Range, Point } = require("lumine");
      const { normalizeMessages } = require("../../lib/helpers");
      const shared = {
        start: { row: 0, column: 2 },
        end: { row: 0, column: 5 },
        row: 3,
        column: 7,
      };
      const diagnostic = {
        severity: "warning",
        excerpt: "shared object",
        location: { file: "/positions.js", position: shared },
        reference: { file: "/log.txt", position: shared },
      };
      const positionCache = new WeakMap();

      assert.equal(Validate.messages("spec", [diagnostic], positionCache), true);
      normalizeMessages("spec", [diagnostic], { positionCache });

      assert.equal(diagnostic.location.position instanceof Range, true);
      assert.equal(diagnostic.reference.position instanceof Point, true);
      assert.equal(diagnostic.location.position.start.column, 2);
      assert.equal(diagnostic.reference.position.row, 3);
    });
  });
});
