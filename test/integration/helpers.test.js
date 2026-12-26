const { describe, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const Helpers = require("../../lib/helpers");

describe("lib/helpers", () => {
  describe("structured diagnostic metadata", () => {
    const message = (overrides = {}) => ({
      severity: "warning",
      excerpt: "numeric input",
      code: 0,
      source: "compiler",
      location: {
        file: "/main.dat",
        position: [
          [0, 1],
          [0, 4],
        ],
      },
      relatedInformation: [
        {
          message: "Defined here",
          location: {
            file: "/part.dat",
            position: [
              [2, 3],
              [2, 7],
            ],
          },
        },
      ],
      ...overrides,
    });

    it("normalizes related locations without replacing zero codes or URI fallbacks", () => {
      const { Range } = require("lumine");
      const entry = message();
      entry.relatedInformation.push({ message: "Remote source", uri: "untitled:other.dat" });
      Helpers.normalizeMessages("spec", [entry]);
      assert.equal(entry.code, 0);
      assert.equal(entry.relatedInformation[0].location.position instanceof Range, true);
      assert.equal(entry.relatedInformation[0].location.position.start.row, 2);
      assert.equal(entry.relatedInformation[1].uri, "untitled:other.dat");
    });

    it("retains canonical identity when related arrays and ranges are rebuilt", () => {
      const first = message();
      const replacement = message();
      Helpers.normalizeMessages("spec", [first, replacement]);
      assert.equal(first.key, replacement.key);
      const change = Helpers.flagMessages([replacement], [first]);
      assert.deepEqual(change.oldKept, [first]);
      assert.deepEqual(change.updated, []);
      assert.deepEqual(change.newAdded, []);
    });

    it("keys code types, sources, related destinations and messages semantically", () => {
      const entries = [
        message(),
        message({ code: "0" }),
        message({ code: 1 }),
        message({ source: "other" }),
        message({
          relatedInformation: [
            {
              message: "Defined here",
              location: {
                file: "/moved.dat",
                position: [
                  [2, 3],
                  [2, 7],
                ],
              },
            },
          ],
        }),
        message({
          relatedInformation: [
            {
              message: "Defined here",
              location: {
                file: "/part.dat",
                position: [
                  [3, 3],
                  [3, 7],
                ],
              },
            },
          ],
        }),
        message({
          relatedInformation: [
            {
              message: "Different reason",
              location: {
                file: "/part.dat",
                position: [
                  [2, 3],
                  [2, 7],
                ],
              },
            },
          ],
        }),
        message({ relatedInformation: [{ message: "Remote source", uri: "untitled:one.dat" }] }),
        message({ relatedInformation: [{ message: "Remote source", uri: "untitled:two.dat" }] }),
      ];
      Helpers.normalizeMessages("spec", entries);
      assert.equal(new Set(entries.map((entry) => entry.key)).size, entries.length);
    });

    it("refreshes a changed related target instead of retaining a stale link", () => {
      const first = message();
      const replacement = message();
      replacement.relatedInformation[0].location.position = [
        [9, 0],
        [9, 1],
      ];
      Helpers.normalizeMessages("spec", [first, replacement]);
      const change = Helpers.flagMessages([replacement], [first]);
      assert.deepEqual(change.oldRemoved, [first]);
      assert.deepEqual(change.newAdded, [replacement]);
    });

    it("does not silently discard changed extensions on related records", () => {
      const first = message();
      const replacement = message();
      first.relatedInformation[0].context = { version: 1 };
      replacement.relatedInformation[0].context = { version: 2 };
      Helpers.normalizeMessages("spec", [first, replacement]);
      assert.equal(first.key, replacement.key);
      const change = Helpers.flagMessages([replacement], [first]);
      assert.deepEqual(change.updated, [replacement]);
      assert.equal(change.oldKept[0].relatedInformation[0].context.version, 2);
    });

    it("recognizes equivalent foreign-realm related records", () => {
      const vm = require("node:vm");
      const first = message({
        relatedInformation: vm.runInNewContext(
          "([{message:'Defined here',location:{file:'/part.dat',position:[[2,3],[2,7]]}}])",
        ),
      });
      const replacement = message({
        relatedInformation: vm.runInNewContext(
          "([{message:'Defined here',location:{file:'/part.dat',position:[[2,3],[2,7]]}}])",
        ),
      });
      Helpers.normalizeMessages("spec", [first, replacement]);
      const change = Helpers.flagMessages([replacement], [first]);
      assert.deepEqual(change.oldKept, [first]);
      assert.deepEqual(change.updated, []);
    });

    it("rejects proxy reuse without inspecting its prototype", () => {
      const prototype = mock.fn(() => {
        throw new Error("Do not inspect");
      });
      const first = message({ relatedInformation: new Proxy([], { getPrototypeOf: prototype }) });
      const replacement = message({
        relatedInformation: new Proxy([], { getPrototypeOf: prototype }),
      });
      Helpers.normalizeMessages("spec", [first, replacement]);
      assert.doesNotThrow(() => Helpers.flagMessages([replacement], [first]));
      assert.equal(prototype.mock.callCount(), 0);
    });
  });

  describe("normalizePath", () => {
    // Providers disagree about how to spell a path. A language server commonly
    // answers with a lowercase drive letter for the `C:\…` it was given, and
    // compared raw that is a different file — so its messages were stored under
    // one spelling, looked up under another, and shown nowhere.
    const windows = process.platform === "win32";

    it("gives one key to the spellings Windows treats as one file", () => {
      const a = Helpers.normalizePath("C:\\Users\\me\\project\\main.py");
      const b = Helpers.normalizePath("c:\\Users\\me\\project\\main.py");
      const c = Helpers.normalizePath("C:/Users/me/project/main.py");
      assert.equal(`${a === b} ${a === c}`, windows ? "true true" : "false false");
    });

    it("keeps POSIX paths exact, where case and separator are meaningful", () => {
      // Only asserted off Windows: two files really can differ by case there.
      if (windows) return;
      assert.notEqual(
        Helpers.normalizePath("/home/me/Main.py"),
        Helpers.normalizePath("/home/me/main.py"),
      );
      assert.equal(Helpers.normalizePath("/home/me/main.py"), "/home/me/main.py");
    });

    it("has no key for something that is not a path", () => {
      assert.equal(Helpers.normalizePath(undefined), null);
      assert.equal(Helpers.normalizePath(null), null);
      assert.equal(Helpers.normalizePath(42), null);
    });

    // Every consumer matches on this rather than spelling the path out again:
    // doing it per message per publish was the largest cost in the update path.
    it("is settled once, when a message is normalized", () => {
      const file = windows ? "C:\\Users\\me\\Main.py" : "/home/me/Main.py";
      const message = {
        severity: "error",
        excerpt: "x",
        location: {
          file,
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      Helpers.normalizeMessages("spec", [message]);

      assert.equal(message.location.normalizedFile, Helpers.normalizePath(file));
    });

    it("uses a named buffer's current path without assigning an explicit file", () => {
      let file = "/named.py";
      const buffer = { getPath: () => file };
      const message = {
        severity: "error",
        excerpt: "x",
        location: {
          buffer,
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      Helpers.normalizeMessages("spec", [message]);
      assert.equal(message.location.normalizedFile, Helpers.normalizePath(file));
      assert.equal(message.location.file, undefined);
      assert.equal(message.location.buffer, buffer);
      assert.equal(Helpers.messageSubject(message), file);
      const key = message.key;
      Helpers.updateMessageKey(message);
      assert.equal(message.key, key);
      file = "/renamed.py";
      Helpers.normalizeMessages("spec", [message]);
      assert.equal(message.location.normalizedFile, Helpers.normalizePath(file));
      assert.notEqual(message.key, key);
      assert.equal(Helpers.messageSubject(message), file);
      assert.equal(message.location.file, undefined);
    });

    it("keeps an explicit file authoritative over a named buffer", () => {
      const file = "/explicit.py";
      const message = {
        severity: "error",
        excerpt: "x",
        location: {
          file,
          buffer: { getPath: () => "/buffer.py" },
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      Helpers.normalizeMessages("spec", [message]);
      assert.equal(message.location.normalizedFile, Helpers.normalizePath(file));
      assert.equal(Helpers.getMessageFile(message), file);
      assert.equal(Helpers.messageSubject(message), file);
    });

    it("has no path for a buffer that has not been named", () => {
      const message = {
        severity: "error",
        excerpt: "x",
        location: {
          buffer: {},
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      Helpers.normalizeMessages("spec", [message]);

      assert.equal(message.location.normalizedFile, null);
      assert.equal(Helpers.getMessageFile(message), null);
      assert.equal(Helpers.messageSubject(message), "untitled");
    });
  });

  // Rendering one line of markdown costs a whole MarkdownIt instance, its
  // plugins, a front-matter parse and a sanitize pass. The panel asks for one
  // per row per render, so the answer is kept.
  describe("renderExcerpt", () => {
    it("renders the markdown a message excerpt carries", () => {
      assert.ok(Helpers.renderExcerpt("`F401` unused").includes("<code>F401</code>"));
    });

    it("renders one excerpt once", () => {
      const render = mock.method(lumine.tools.markdown, "render");
      const first = Helpers.renderExcerpt("cached excerpt");
      const second = Helpers.renderExcerpt("cached excerpt");

      assert.equal(second, first);
      assert.equal(render.mock.callCount(), 1);
    });

    it("still tells two excerpts apart", () => {
      assert.notEqual(Helpers.renderExcerpt("one"), Helpers.renderExcerpt("two"));
    });

    it("renders whatever a provider put in place of a string", () => {
      assert.doesNotThrow(() => Helpers.renderExcerpt(undefined));
    });
  });

  describe("matchesIgnoreGlob", () => {
    it("does not match a missing path", () => {
      assert.equal(Helpers.matchesIgnoreGlob(null, "**/*.min.{js,css}"), false);
    });

    it("matches the configured ignore glob", () => {
      assert.equal(Helpers.matchesIgnoreGlob("src/vendor/lib.min.js", "**/*.min.{js,css}"), true);
      assert.equal(Helpers.matchesIgnoreGlob("src/app.js", "**/*.min.{js,css}"), false);
    });

    // The compiled glob is kept between calls, so a changed setting has to take
    // effect and a stale pattern must not answer for the new one.
    it("follows the glob changing", () => {
      assert.equal(Helpers.matchesIgnoreGlob("src/app.js", "**/*.min.js"), false);
      assert.equal(Helpers.matchesIgnoreGlob("src/app.js", "**/app.js"), true);
      assert.equal(Helpers.matchesIgnoreGlob("src/app.js", "**/*.min.js"), false);
    });

    // picomatch throws on an empty pattern, and clearing the setting is how a
    // user says they want nothing ignored.
    it("matches nothing when the glob is empty", () => {
      assert.equal(Helpers.matchesIgnoreGlob("src/vendor/lib.min.js", ""), false);
    });
  });

  describe("flagMessages", () => {
    it("splits inputs into kept / removed / added by key", () => {
      const a = { key: "A" };
      const b = { key: "B" };
      const c = { key: "C" };
      const result = Helpers.flagMessages([a, c], [a, b]);
      assert.deepEqual(
        result.oldKept.map((m) => m.key),
        ["A"],
      );
      assert.deepEqual(
        result.oldRemoved.map((m) => m.key),
        ["B"],
      );
      assert.deepEqual(
        result.newAdded.map((m) => m.key),
        ["C"],
      );
    });

    it("returns null when inputs are undefined", () => {
      assert.equal(Helpers.flagMessages(undefined, []), null);
    });

    it("treats an empty old set as all-added", () => {
      const a = { key: "A" };
      const result = Helpers.flagMessages([a], []);
      assert.deepEqual(result.newAdded, [a]);
      assert.deepEqual(result.oldKept, []);
      assert.deepEqual(result.oldRemoved, []);
    });

    it("ignores a marker's live display range when comparing snapshots", () => {
      const a = {
        key: "same",
        location: {
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      Object.defineProperty(a.location, "displayRange", {
        enumerable: true,
        get: mock.fn(() => {
          throw new Error("should not be read");
        }),
      });
      const b = {
        key: "same",
        location: {
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };

      const result = Helpers.flagMessages([b], [a]);

      assert.equal(result.oldKept[0] === a, true);
      assert.deepEqual(result.updated, []);
    });

    it("refreshes changed marker invalidation policies outside the key", () => {
      const a = {
        severity: "warning",
        excerpt: "same",
        location: {
          file: "/a.js",
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      const b = {
        severity: "warning",
        excerpt: "same",
        location: {
          file: "/a.js",
          position: [
            [0, 0],
            [0, 1],
          ],
        },
      };
      Helpers.normalizeMessages("spec", [a], { markerInvalidation: "touch" });
      Helpers.normalizeMessages("spec", [b], { markerInvalidation: "never" });

      assert.equal(a.key, b.key);
      assert.deepEqual(Helpers.flagMessages([b], [a]).updated, [b]);
    });

    it("preserves removed duplicate occurrences in snapshot order", () => {
      const first = { key: "duplicate" };
      const middle = { key: "other" };
      const last = { key: "duplicate" };

      const result = Helpers.flagMessages([{ key: "duplicate" }], [first, middle, last]);

      assert.deepEqual(result.oldKept, [first]);
      assert.deepEqual(result.oldRemoved, [middle, last]);
    });

    it("reuses a key index without consuming its duplicate occurrences", () => {
      const original = [{ key: "same" }, { key: "same" }];
      const index = Helpers.createMessageKeyIndex(original);

      for (let i = 0; i < 3; i++) {
        const result = Helpers.flagMessages([{ key: "same" }, { key: "same" }], original, index);
        assert.equal(result.oldKept[0], original[0]);
        assert.equal(result.oldKept[1], original[1]);
        assert.deepEqual(result.newAdded, []);
        assert.deepEqual(result.oldRemoved, []);
      }
    });

    it("rebuilds a key index after an existing object changes its key", () => {
      const original = [{ key: "before" }];
      const index = Helpers.createMessageKeyIndex(original);
      original[0].key = "after";

      const result = Helpers.flagMessages([{ key: "after" }], original, index);

      assert.equal(result.oldKept[0], original[0]);
      assert.deepEqual(result.newAdded, []);
      assert.deepEqual(result.oldRemoved, []);
    });
  });

  describe("normalizeMessages", () => {
    const message = (overrides = {}) => ({
      severity: "hint",
      excerpt: "unused",
      location: {
        file: "/a.js",
        position: [
          [0, 0],
          [0, 1],
        ],
      },
      ...overrides,
    });

    it("leaves a message with no tags alone", () => {
      const msg = message();
      Helpers.normalizeMessages("my-linter", [msg]);
      assert.equal("tags" in msg, false);
      assert.ok(msg.key.includes("$TAGS:null"));
    });

    it("rewrites tags into canonical order in place", () => {
      const msg = message({ tags: ["deprecated", "unnecessary"] });
      Helpers.normalizeMessages("my-linter", [msg]);
      assert.deepEqual(msg.tags, ["unnecessary", "deprecated"]);
    });

    it("drops the field when only unknown tags were supplied", () => {
      const msg = message({ tags: ["bogus"] });
      Helpers.normalizeMessages("my-linter", [msg]);
      assert.equal("tags" in msg, false);
    });

    // flagMessages diffs purely by key, so a tag change has to change the key
    // or the decoration goes stale for the rest of the session.
    it("gives two otherwise identical messages different keys when tags differ", () => {
      const plain = message();
      const tagged = message({ tags: ["unnecessary"] });
      Helpers.normalizeMessages("my-linter", [plain, tagged]);
      assert.notEqual(plain.key, tagged.key);
    });

    it("gives the same key regardless of the order tags arrived in", () => {
      const a = message({ tags: ["deprecated", "unnecessary"] });
      const b = message({ tags: ["unnecessary", "deprecated"] });
      Helpers.normalizeMessages("my-linter", [a, b]);
      assert.equal(a.key, b.key);
    });

    it("preserves the existing key format with batch-local prefixes", () => {
      const messages = [
        message(),
        message({
          linterName: "other",
          reference: {
            file: "/log.txt",
            position: [2, 4],
          },
        }),
      ];
      Helpers.normalizeMessages("spec", messages);

      for (const entry of messages) {
        const batched = entry.key;
        Helpers.updateMessageKey(entry);
        assert.equal(entry.key, batched);
      }
    });

    it("recomputes changed file paths between normalization batches", () => {
      const entry = message();
      Helpers.normalizeMessages("spec", [entry]);
      const previousKey = entry.key;
      entry.location.file = "/other.js";

      Helpers.normalizeMessages("spec", [entry]);

      assert.notEqual(entry.key, previousKey);
      assert.equal(entry.location.normalizedFile, Helpers.normalizePath("/other.js"));
    });
  });

  describe("description resolution", () => {
    it("reads the string form without resolving anything", async () => {
      const msg = { description: "Ruff: F401" };
      assert.equal(Helpers.getDescription(msg), "Ruff: F401");
      assert.equal(Helpers.hasLazyDescription(msg), false);
      assert.equal(await Helpers.resolveDescription(msg), "Ruff: F401");
    });

    it("reports nothing for a message with no description", async () => {
      const msg = { excerpt: "boom" };
      assert.equal(Helpers.getDescription(msg), null);
      assert.equal(Helpers.hasLazyDescription(msg), false);
      assert.equal(await Helpers.resolveDescription(msg), null);
    });

    it("calls the function form once and serves the result from cache after", async () => {
      let calls = 0;
      const msg = {
        description: () => {
          calls++;
          return Promise.resolve("the long form");
        },
      };
      assert.equal(Helpers.hasLazyDescription(msg), true);
      assert.equal(Helpers.getDescription(msg), null);

      assert.equal(await Helpers.resolveDescription(msg), "the long form");
      assert.equal(await Helpers.resolveDescription(msg), "the long form");
      assert.equal(calls, 1);
      assert.equal(Helpers.getDescription(msg), "the long form");
      assert.equal(Helpers.hasLazyDescription(msg), false);
    });

    it("swallows a throwing description and does not retry it", async () => {
      let calls = 0;
      const msg = {
        description: () => {
          calls++;
          throw new Error("nope");
        },
      };
      mock.method(console, "error", () => {});
      assert.equal(await Helpers.resolveDescription(msg), null);
      assert.equal(await Helpers.resolveDescription(msg), null);
      assert.equal(calls, 1);
      assert.notEqual(console.error.mock.callCount(), 0);
    });
  });
});
