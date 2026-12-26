const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
let LinterUI;
let normalizeMessages;

// linter-ui owns the two marker axes: one layer per severity, one per tag. The
// decorations it registers are *layer* decorations, and editor.getDecorations()
// only walks per-marker decorations, so every rendering assertion here reads the
// DOM instead.
describe("lib/linter-ui", () => {
  let ui;
  let editor;
  let buffer;
  let extraEditors;

  // Attach the editor element directly, with an explicit size: a component that
  // believes it is invisible skips its update entirely, so a workspace-hosted
  // editor in a headless spec never paints the decorations these specs read.
  beforeEach(async () => {
    // Earlier lifecycle specs may have unloaded the package's module generation.
    LinterUI = require("../../lib/linter-ui");
    ({ normalizeMessages } = require("../../lib/helpers"));
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("const unused = 1;\nlegacy();\n");
    const element = lumine.views.getView(editor);
    element.style.height = "600px";
    element.style.width = "800px";
    globalThis.attachToDOM(element);
    buffer = editor.getBuffer();
    extraEditors = [];
    ui = new LinterUI();
    ui.patchEditor(editor);
    ui.setActiveItem(editor);
  });

  afterEach(() => {
    if (ui) {
      ui.dispose();
      ui = null;
    }
    for (const extraEditor of extraEditors) {
      extraEditor.destroy();
    }
    editor.destroy();
  });

  // location.buffer short-circuits the path matching in assignMessages, so no
  // fixture file has to exist on disk.
  const message = (overrides = {}) => ({
    severity: "hint",
    excerpt: "unused",
    location: {
      file: "/spec.js",
      buffer,
      position: [
        [0, 6],
        [0, 12],
      ],
    },
    ...overrides,
  });

  const publish = (messages, removed = []) => {
    normalizeMessages("spec", messages);
    ui.render({ added: messages, removed, messages });
  };

  // updateSync rather than getNextUpdatePromise: the decorations are in place by
  // the time render() returns, and awaiting a scheduled frame only adds a way
  // for the spec to hang.
  const rendered = (selector) => {
    const element = lumine.views.getView(editor);
    element.getComponent().updateSync();
    return element.querySelectorAll(selector);
  };

  describe("marker layers", () => {
    it("creates a layer for every severity and every tag", () => {
      assert.deepEqual(Object.keys(buffer.linterUI.severityLayers), [
        "error",
        "warning",
        "info",
        "hint",
      ]);
      assert.deepEqual(Object.keys(buffer.linterUI.tagLayers), ["unnecessary", "deprecated"]);
    });
  });

  describe("indexed diagnostic ownership", () => {
    for (const prepared of [false, true]) {
      it(`reanchors overlapping snapshot keys after newline edits (${prepared ? "prepared" : "sync"})`, async () => {
        const MessageRegistry = require("../../lib/message-registry");
        const registry = new MessageRegistry();
        const provider = { name: "spec" };
        const subscription = registry.onDidUpdateMessages((change) => ui.render(change));
        const publishRows = async (rows) => {
          const messages = rows.map((row) =>
            message({
              tags: ["unnecessary"],
              location: {
                file: "/spec.js",
                buffer,
                position: [
                  [row, 0],
                  [row, 5],
                ],
              },
            }),
          );
          normalizeMessages("spec", messages, { markerInvalidation: "never" });
          const request = { messages, linter: provider, buffer };
          if (prepared)
            request.preparation = await registry.prepare(request, {
              current: () => true,
              yieldIfNeeded: async () => true,
            });
          registry.set(request);
        };
        const expectRows = (rows) => {
          for (const row of rows) {
            assert.equal(ui.getMessagesAtPosition(editor, [row, 2]).length, 1);
            for (const layer of [
              buffer.linterUI.severityLayers.hint,
              buffer.linterUI.tagLayers.unnecessary,
            ]) {
              assert.equal(
                layer.findMarkers({
                  intersectsRange: [
                    [row, 1],
                    [row, 4],
                  ],
                }).length,
                1,
              );
            }
          }
          assert.equal(buffer.linterUI.markerMap.size, rows.length);
        };
        try {
          editor.setText("header\nc_int\nc_int\nc_int\nc_int\n");
          await publishRows([1, 2, 3, 4]);
          buffer.insert([0, 6], "\n\n");
          expectRows([3, 4, 5, 6]);
          await publishRows([3, 4, 5, 6]);
          expectRows([3, 4, 5, 6]);
          buffer.delete([
            [0, 6],
            [2, 0],
          ]);
          expectRows([1, 2, 3, 4]);
          await publishRows([1, 2, 3, 4]);
          expectRows([1, 2, 3, 4]);
          // The byte-identical report must also repair a touched, collapsed span.
          buffer.transact(() => {
            buffer.delete([
              [1, 0],
              [1, 5],
            ]);
            buffer.insert([1, 0], "c_int");
          });
          await publishRows([1, 2, 3, 4]);
          expectRows([1, 2, 3, 4]);
        } finally {
          subscription.dispose();
          registry.dispose();
        }
      });
    }

    it("keeps anchors and avoids live range reads for an updated canonical extension", () => {
      const original = message({ lspDiagnostic: { data: { version: 1 } } });
      publish([original]);
      const marker = buffer.linterUI.markerMap.get(original.key)[0];
      const layer = buffer.linterUI.severityLayers[original.severity];
      const reads = mock.method(layer, "getMarkerRange");
      original.lspDiagnostic = { data: { version: 2 } };

      ui.render({ added: [], removed: [], updated: [original], messages: [original] });

      // Object matchers eagerly pretty-print diagnostics and invoke their live
      // getters even when the assertion passes. Capture the publication first.
      const rangeReads = reads.mock.callCount();
      assert.equal(rangeReads, 0);
      assert.equal(buffer.linterUI.markerMap.get(original.key)[0], marker);
      assert.equal(buffer.linterUI.markerMessages.get(marker.id).message, original);
      assert.equal(ui.getMessagesAtPosition(editor, [0, 8])[0].lspDiagnostic.data.version, 2);
    });

    it("validates projected row order when a late editor catches up with standing messages", async () => {
      let target;
      ui.addItemAdapter({
        getMarkerLocationsForMessage: (diagnostic) =>
          target
            ? [
                {
                  buffer: target,
                  displayRange:
                    diagnostic.excerpt === "first"
                      ? [
                          [120, 0],
                          [120, 1],
                        ]
                      : [
                          [20, 0],
                          [20, 1],
                        ],
                },
              ]
            : [],
      });
      const first = message({
        excerpt: "first",
        location: {
          file: "/book.ipynb",
          position: [
            [2, 0],
            [2, 1],
          ],
        },
      });
      const second = message({
        excerpt: "second",
        location: {
          file: "/book.ipynb",
          position: [
            [10, 0],
            [10, 1],
          ],
        },
      });
      publish([first, second]);
      const late = lumine.workspace.buildTextEditor();
      extraEditors.push(late);
      late.setText(Array(151).fill("x").join("\n"));
      target = late.getBuffer();
      ui.patchEditor(late);
      ui.setActiveItem(late);
      await Promise.resolve();
      assert.equal(target.linterUI.hasProjectedMessages, true);
      assert.equal(target.linterUI.indexRowsOrdered, null);
      late.setCursorBufferPosition([0, 0]);
      assert.equal(ui.getNextMessage().excerpt, "first");
      assert.equal(target.linterUI.indexRowsOrdered, false);
    });

    it("rebinds metadata replacements to their existing live anchor and deletes the latest origin", async () => {
      const original = message();
      publish([original]);
      const marker = buffer.linterUI.markerMap.get(original.key)[0];
      buffer.insert([0, 0], "xx");
      const replacement = message({ solutions: [] });
      normalizeMessages("spec", [replacement]);
      assert.equal(replacement.key, original.key);
      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement] });
      assert.equal(buffer.linterUI.markerMap.get(replacement.key)[0], marker);
      assert.equal(buffer.linterUI.markerMessages.get(marker.id).message, replacement);
      assert.equal(replacement.location.displayRange.start.column, 8);
      assert.equal(
        typeof Object.getOwnPropertyDescriptor(original.location, "displayRange").get,
        "undefined",
      );
      editor.setCursorBufferPosition([0, 9]);
      assert.equal(ui.getCurrentMessage(), replacement);
      ui.onDeleteMessages = mock.fn();
      buffer.delete([
        [0, 8],
        [0, 10],
      ]);
      await Promise.resolve();
      assert.deepEqual(
        ui.onDeleteMessages.mock.calls.map((call) => call.arguments),
        [[[replacement]]],
      );
    });

    it("rebuilds a retained key when its marker invalidation policy changes", () => {
      const original = message();
      normalizeMessages("spec", [original], { markerInvalidation: "never" });
      ui.render({ added: [original], removed: [], messages: [original] });
      const marker = buffer.linterUI.markerMap.get(original.key)[0];
      const replacement = message();
      normalizeMessages("spec", [replacement], { markerInvalidation: "touch" });
      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement] });
      assert.equal(marker.isDestroyed(), true);
      assert.equal(
        buffer.linterUI.markerMap.get(replacement.key)[0].getInvalidationStrategy(),
        "touch",
      );
    });

    it("keeps duplicate occurrences and unmarked severities in lookup results", () => {
      const first = message();
      const duplicate = message();
      const other = message({ severity: "other" });
      publish([first, duplicate, other]);
      editor.setCursorBufferPosition([0, 8]);
      const found = ui.getMessagesAtPosition(editor, editor.getCursorBufferPosition());
      assert.deepEqual(found, [first, duplicate, other]);
      assert.equal(buffer.linterUI.unmarkedMessages.length, 2);
    });

    it("updates indexed and static lookup immediately when the large-file threshold changes", () => {
      const diagnostic = message();
      publish([diagnostic]);
      editor.setCursorBufferPosition([0, 8]);
      lumine.config.set("linter.largeFileLineCount", 1);
      assert.equal(buffer.linterUI.markerMap.size, 0);
      assert.equal(ui.getCurrentMessage(), diagnostic);
      lumine.config.set("linter.largeFileLineCount", 20000);
      assert.equal(buffer.linterUI.markerMap.size, 1);
      assert.deepEqual(buffer.linterUI.unmarkedMessages, []);
      assert.equal(ui.getCurrentMessage(), diagnostic);
    });

    it("keeps unrelated buffers out of inline marker reconciliation", () => {
      const otherEditor = lumine.workspace.buildTextEditor();
      extraEditors.push(otherEditor);
      otherEditor.setText("const unused = 1;");
      ui.patchEditor(otherEditor);
      const original = message();
      const other = message({
        location: {
          file: "/other.js",
          buffer: otherEditor.getBuffer(),
          position: [
            [0, 6],
            [0, 12],
          ],
        },
      });
      publish([original, other]);
      const layer = otherEditor.getBuffer().linterUI.severityLayers.hint;
      const reads = mock.method(layer, "getMarkerRange");
      const replacement = message({ solutions: [] });
      normalizeMessages("spec", [replacement]);
      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement, other] });
      assert.equal(reads.mock.callCount(), 0);
      assert.deepEqual(otherEditor.getBuffer().linterUI.messages, [other]);
    });

    it("groups a late batch of editors once and reconciles only changed buffers", async () => {
      const targets = [lumine.workspace.buildTextEditor(), lumine.workspace.buildTextEditor()];
      extraEditors.push(...targets);
      const direct = targets.map((target) => {
        target.setText("const unused = 1;");
        const diagnostic = message();
        diagnostic.location.buffer = target.getBuffer();
        return diagnostic;
      });
      const messages = [message(), ...direct];
      publish(messages);
      await Promise.resolve();
      const filter = mock.fn(Array.prototype.filter);
      Object.defineProperty(messages, "filter", { value: filter });
      const unrelated = mock.method(buffer, "batchMarkerLayerUpdates");
      for (const target of targets) ui.patchEditor(target);
      await Promise.resolve();

      assert.equal(filter.mock.callCount(), 0);
      for (const [index, target] of targets.entries()) {
        assert.deepEqual(target.getBuffer().linterUI.messages, [direct[index]]);
        assert.equal(target.getBuffer().linterUI.markerMap.size, 1);
      }
      targets[0].setText("const unused = 2;");
      assert.equal(targets[0].getBuffer().linterUI.markerMap.size, 1);
      assert.equal(unrelated.mock.callCount(), 0);
    });
  });

  describe("rendering", () => {
    it("decorates a hint with its severity class", () => {
      publish([message()]);
      const spans = rendered(".linter-text.hint");
      assert.ok(spans.length > 0);
    });

    // The severity marker and the tag marker cover the same range, and the
    // editor merges overlapping text decorations into ONE span carrying every
    // class. This is the assertion that pins the whole two-axis design.
    it("puts the severity class and the tag class on the same span", () => {
      publish([message({ tags: ["unnecessary"] })]);
      const spans = rendered(".linter-text.hint.linter-tag-unnecessary");
      assert.equal(spans.length, 1);
      assert.equal(spans[0].textContent, "unused");
    });

    it("carries both tags at once", () => {
      publish([message({ tags: ["unnecessary", "deprecated"] })]);
      const spans = rendered(".linter-text.hint.linter-tag-unnecessary.linter-tag-deprecated");
      assert.equal(spans.length, 1);
    });

    it("tags nothing when the message has no tags", () => {
      publish([message()]);
      const tagged = rendered("[class*='linter-tag-']");
      assert.equal(tagged.length, 0);
    });

    it("decorates a non-empty range that ends exactly at EOF", () => {
      editor.setText("const unused");
      publish([message()]);

      const spans = rendered(".linter-text.hint");
      assert.equal(spans.length, 1);
      assert.equal(spans[0].textContent, "unused");
    });

    it("expands a zero-width diagnostic at EOF across its line", () => {
      editor.setText("const unused");
      publish([
        message({
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [0, 12],
              [0, 12],
            ],
          },
        }),
      ]);

      const spans = rendered(".linter-text.hint");
      assert.equal(spans.length, 1);
      assert.equal(spans[0].textContent, "const unused");
    });

    // Tags decorate text only; the gutter dot carries the severity alone.
    it("never puts a tag class in the gutter", () => {
      publish([message({ tags: ["deprecated"] })]);
      const gutter = rendered(".linter-line-number[class*='linter-tag-']");
      assert.equal(gutter.length, 0);
    });
  });

  describe("marker bookkeeping", () => {
    const markersFor = (msg) => buffer.linterUI.markerMap.get(msg.key);

    it("tracks one marker per message plus one per tag", () => {
      const plain = message();
      const one = message({ tags: ["unnecessary"], excerpt: "one" });
      const both = message({ tags: ["unnecessary", "deprecated"], excerpt: "both" });
      publish([plain, one, both]);
      assert.equal(markersFor(plain).length, 1);
      assert.equal(markersFor(one).length, 2);
      assert.equal(markersFor(both).length, 3);
    });

    it("collects the tag markers when a message loses its tags", () => {
      const tagged = message({ tags: ["deprecated"] });
      publish([tagged]);
      assert.equal(buffer.linterUI.tagLayers.deprecated.getMarkerCount(), 1);

      const plain = message();
      normalizeMessages("spec", [plain]);
      assert.notEqual(plain.key, tagged.key);
      ui.render({ added: [plain], removed: [tagged], messages: [plain] });

      assert.equal(buffer.linterUI.tagLayers.deprecated.getMarkerCount(), 0);
      assert.equal(buffer.linterUI.markerMap.size, 1);
    });

    // Validation is skipped outside dev mode on two of the three intake paths,
    // so an out-of-model severity reaches updateMarkers in a release build. It
    // used to throw here and take the whole render down with it.
    it("skips a severity outside the model without throwing", () => {
      const bogus = { ...message({ excerpt: "bogus" }), severity: "boom" };
      const good = message();
      assert.doesNotThrow(() => publish([bogus, good]));
      assert.equal(buffer.linterUI.markerMap.has(bogus.key), false);
      assert.equal(markersFor(good).length, 1);
    });

    it("keeps markers valid while their provider recomputes", () => {
      const tracked = message({ tags: ["unnecessary"] });
      normalizeMessages("spec", [tracked], { markerInvalidation: "never" });
      ui.render({ added: [tracked], removed: [], messages: [tracked] });
      const markers = markersFor(tracked);

      editor.setTextInBufferRange(
        [
          [0, 7],
          [0, 7],
        ],
        "x",
      );

      assert.equal(
        markers.every((marker) => marker.isValid()),
        true,
      );
      assert.equal(buffer.linterUI.markerMap.get(tracked.key), markers);
      assert.deepEqual(tracked.location.displayRange, markers[0].getRange());
    });

    it("keeps message interactions with a marker shifted by an earlier edit", () => {
      const tracked = message();
      publish([tracked]);
      const marker = markersFor(tracked)[0];

      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        "prefix\n",
      );

      assert.equal(marker.isValid(), true);
      assert.deepEqual(marker.getRange().serialize(), [
        [1, 6],
        [1, 12],
      ]);
      assert.deepEqual(tracked.location.position.serialize(), [
        [0, 6],
        [0, 12],
      ]);
      assert.deepEqual(tracked.location.displayRange, marker.getRange());

      editor.setCursorBufferPosition([1, 8]);
      assert.equal(ui.getCurrentMessage(), tracked);
      const scrollRequests = [];
      const subscription = editor.onDidRequestAutoscroll((request) => scrollRequests.push(request));
      lumine.config.set("editor.scrollZone", [20, 80]);
      ui.revealMessage(tracked);
      assert.deepEqual(editor.getCursorBufferPosition().toArray(), [1, 6]);
      assert.deepEqual(
        scrollRequests.map((request) => request.options.mode),
        [[20, 80]],
      );

      lumine.config.set("editor.scrollZone", [30]);
      ui.revealMessage(tracked);
      assert.deepEqual(scrollRequests.at(-1).options.mode, [30, 30]);
      subscription.dispose();
    });

    it("does not read an unrelated diagnostic's display range while typing", () => {
      const tracked = message();
      publish([tracked]);
      const readRange = mock.getter(tracked.location, "displayRange");

      buffer.insert([1, 0], "x");

      assert.equal(readRange.mock.callCount(), 0);
      assert.deepEqual(tracked.location.displayRange.serialize(), [
        [0, 6],
        [0, 12],
      ]);
      assert.equal(readRange.mock.callCount(), 1);
    });

    it("freezes the live range when the UI releases its marker", () => {
      const tracked = message();
      publish([tracked]);
      buffer.insert([0, 0], "prefix\n");

      ui.dispose();
      ui = null;

      assert.equal(
        Object.getOwnPropertyDescriptor(tracked.location, "displayRange").get,
        undefined,
      );
      assert.deepEqual(tracked.location.displayRange.serialize(), [
        [1, 6],
        [1, 12],
      ]);
    });

    it("rebuilds classic diagnostics after a whole-buffer replace without retiring them", async () => {
      const tracked = message({ tags: ["unnecessary"] });
      ui.onDeleteMessages = mock.fn();
      publish([tracked]);
      const previous = markersFor(tracked);

      buffer.setText("const unused = 2;\nanother();\n");
      await Promise.resolve();

      assert.equal(ui.onDeleteMessages.mock.callCount(), 0);
      assert.notEqual(markersFor(tracked), previous);
      assert.equal(
        markersFor(tracked).every((marker) => marker.isValid()),
        true,
      );
      assert.deepEqual(tracked.location.displayRange.serialize(), [
        [0, 6],
        [0, 12],
      ]);
    });

    it("does not extend an anchored zero-width diagnostic over inserted text", () => {
      editor.setText("const unused");
      const tracked = message({
        tags: ["unnecessary"],
        location: {
          file: "/spec.js",
          buffer,
          position: [
            [0, 12],
            [0, 12],
          ],
        },
      });
      normalizeMessages("spec", [tracked], { markerInvalidation: "never" });
      ui.render({ added: [tracked], removed: [], messages: [tracked] });
      const markers = markersFor(tracked);

      editor.setTextInBufferRange(
        [
          [0, 12],
          [0, 12],
        ],
        ".",
      );

      assert.equal(
        markers.every((marker) => marker.isValid()),
        true,
      );
      assert.deepEqual(
        markers.map((marker) => marker.getRange().serialize()),
        [
          [
            [0, 0],
            [0, 12],
          ],
          [
            [0, 0],
            [0, 12],
          ],
        ],
      );
    });

    it("invalidates markers by touch by default", () => {
      const classic = message({ tags: ["unnecessary"] });
      publish([classic]);
      const markers = markersFor(classic);

      editor.setTextInBufferRange(
        [
          [0, 7],
          [0, 7],
        ],
        "x",
      );

      assert.equal(
        markers.every((marker) => !marker.isValid()),
        true,
      );
    });
  });

  // Inline decorations are skipped for a file too big to be worth decorating.
  // The verdict used to be taken once, when the editor was first seen, so a file
  // that grew past the threshold went on being decorated and one that was
  // generated long and then emptied never got its decorations back.
  describe("a buffer too large to decorate", () => {
    // Past the default longLineLength, and appended rather than set so the
    // markers already on the first row are not invalidated by the edit itself.
    const longLine = "x".repeat(5000);

    const onRow = (excerpt, row) =>
      message({
        excerpt,
        location: {
          file: "/spec.js",
          buffer,
          position: [
            [row, 0],
            [row, 6],
          ],
        },
      });

    it("decorates nothing once the buffer has grown past the threshold", () => {
      publish([message()]);
      assert.equal(buffer.linterUI.markerMap.size, 1);

      buffer.append(`${longLine}\n`);
      publish([onRow("after growing", 1)]);

      assert.equal(buffer.linterUI.isLargeFile, true);
      // Including whatever was decorated while it was small enough: nothing
      // maintains those markers from here.
      assert.equal(buffer.linterUI.markerMap.size, 0);
    });

    it("decorates everything it holds once the buffer is small again", () => {
      buffer.append(`${longLine}\n`);
      const first = message({ excerpt: "while large" });
      publish([first]);
      assert.equal(buffer.linterUI.isLargeFile, true);
      assert.equal(buffer.linterUI.markerMap.size, 0);

      buffer.deleteRow(2);
      const second = onRow("while small", 1);
      normalizeMessages("spec", [second]);
      ui.render({ added: [second], removed: [], messages: [first, second] });

      assert.equal(buffer.linterUI.isLargeFile, false);
      // Both of them: the one published while it was too large was never
      // decorated, so it is new here too.
      assert.equal(buffer.linterUI.markerMap.size, 2);
    });

    it("measures again when the threshold changes", () => {
      buffer.append(`${"x".repeat(600)}\n`);
      publish([message()]);
      assert.equal(buffer.linterUI.isLargeFile, false);

      lumine.config.set("linter.longLineLength", 500);
      publish([onRow("after the setting changed", 1)]);

      assert.equal(buffer.linterUI.isLargeFile, true);
    });
  });

  // The buffer set is read twice on every publish. It used to be rebuilt from
  // the workspace each time, which meant flattening every pane container's
  // items; it is kept now, against the number of editors showing each buffer.
  describe("which buffers the UI knows about", () => {
    const buffersOf = () => Array.from(ui.getBuffers());

    it("keeps a buffer while another editor is still showing it", () => {
      const split = lumine.workspace.buildTextEditor({ buffer });
      ui.patchEditor(split);
      assert.deepEqual(buffersOf(), [buffer]);

      split.destroy();

      assert.deepEqual(buffersOf(), [buffer]);
      assert.notEqual(buffer.linterUI, undefined);
    });

    it("retires the buffer's layers with the last editor showing it", () => {
      const other = lumine.workspace.buildTextEditor();
      const otherBuffer = other.getBuffer();
      ui.patchEditor(other);
      const layer = otherBuffer.linterUI.severityLayers.error;
      assert.equal(buffersOf().length, 2);

      other.destroy();

      assert.deepEqual(buffersOf(), [buffer]);
      assert.equal(otherBuffer.linterUI, undefined);
      assert.equal(layer.isDestroyed(), true);
    });

    it("patches a buffer again after it has been released", () => {
      const other = lumine.workspace.buildTextEditor();
      const otherBuffer = other.getBuffer();
      ui.patchEditor(other);
      otherBuffer.retain();
      try {
        other.destroy();

        const reopened = lumine.workspace.buildTextEditor({ buffer: otherBuffer });
        extraEditors.push(reopened);
        ui.patchEditor(reopened);

        assert.equal(otherBuffer.linterUI.severityLayers.error.isDestroyed(), false);
        assert.equal(buffersOf().length, 2);
      } finally {
        otherBuffer.release();
      }
    });
  });

  describe("adapter marker projection", () => {
    const buildVisibleEditor = () => {
      const target = lumine.workspace.buildTextEditor();
      target.setText("const unused = 1;\n");
      const element = lumine.views.getView(target);
      element.style.height = "600px";
      element.style.width = "800px";
      globalThis.attachToDOM(element);
      extraEditors.push(target);
      ui.patchEditor(target);
      return target;
    };

    const renderEditor = (target) => {
      const element = lumine.views.getView(target);
      element.getComponent().updateSync();
      return element.querySelectorAll(".linter-text.hint");
    };

    it("hands the messages straight back when no adapter projects", () => {
      const messages = [message()];
      normalizeMessages("spec", messages);

      assert.equal(ui.getMarkerMessages(messages), messages);

      ui.addItemAdapter({ getMarkerLocationsForMessage: () => [{ buffer }] });
      assert.notEqual(ui.getMarkerMessages(messages), messages);
    });

    it("renders one registry message in every projected split buffer", () => {
      const splitEditor = buildVisibleEditor();
      const splitBuffer = splitEditor.getBuffer();
      const originalBuffer = { name: "notebook source buffer" };
      const original = message({
        location: {
          file: "/notebook.ipynb",
          buffer: originalBuffer,
          cell: 1,
          position: [
            [0, 6],
            [0, 12],
          ],
        },
      });
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }, { buffer: splitBuffer }],
      });

      publish([original]);

      assert.ok(renderEditor(editor).length > 0);
      assert.ok(renderEditor(splitEditor).length > 0);
      assert.deepEqual(ui.allMessages, [original]);
      assert.equal(original.location.buffer, originalBuffer);
      assert.equal(buffer.linterUI.messages.length, 1);
      assert.equal(splitBuffer.linterUI.messages.length, 1);
      assert.equal(buffer.linterUI.messages[0].location.buffer, buffer);
      assert.equal(splitBuffer.linterUI.messages[0].location.buffer, splitBuffer);
      assert.notEqual(buffer.linterUI.messages[0].location.displayRange, undefined);
      assert.notEqual(splitBuffer.linterUI.messages[0].location.displayRange, undefined);
    });

    it("removes projected markers from every target buffer", () => {
      const splitEditor = buildVisibleEditor();
      const splitBuffer = splitEditor.getBuffer();
      const original = message();
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }, { buffer: splitBuffer }],
      });
      publish([original]);

      ui.render({ added: [], removed: [original], messages: [] });

      assert.equal(buffer.linterUI.markerMap.size, 0);
      assert.equal(splitBuffer.linterUI.markerMap.size, 0);
      assert.deepEqual(buffer.linterUI.messages, []);
      assert.deepEqual(splitBuffer.linterUI.messages, []);
    });

    it("keeps a never-invalidated projected marker through an edit that touches it", () => {
      // The shape language-server cell diagnostics arrive in: file and cell,
      // no buffer of their own — the adapter's projection is the only way
      // onto a buffer. The delegate said "never", and the invalidation is
      // recorded against the ORIGINAL message; asking with the projected
      // clone used to answer "touch", so the first keystroke that brushed a
      // notebook marker destroyed it for good.
      const original = message({
        location: {
          file: "/notebook.ipynb",
          cell: 1,
          position: [
            [0, 6],
            [0, 12],
          ],
        },
      });
      normalizeMessages("spec", [original], { markerInvalidation: "never" });
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }],
      });
      ui.render({ added: [original], removed: [], messages: [original] });
      assert.equal(buffer.linterUI.markerMap.size, 1);

      // An edit inside the marker range — what typing or an undo does.
      editor.setTextInBufferRange(
        [
          [0, 8],
          [0, 8],
        ],
        "x",
      );
      assert.equal(buffer.linterUI.markerMap.size, 1);
      assert.equal(buffer.linterUI.markerMap.values().next().value[0].isDestroyed(), false);
    });

    it("re-creates markers the map lost while their messages stayed current", () => {
      const original = message({
        location: {
          file: "/notebook.ipynb",
          cell: 1,
          position: [
            [0, 6],
            [0, 12],
          ],
        },
      });
      normalizeMessages("spec", [original], { markerInvalidation: "never" });
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }],
      });
      ui.render({ added: [original], removed: [], messages: [original] });
      assert.equal(buffer.linterUI.markerMap.size, 1);

      // Whatever desyncs the map from the current set — a transient
      // projection failure, an external teardown — the next render with no
      // added or removed messages must repair it.
      for (const markers of buffer.linterUI.markerMap.values())
        for (const marker of markers) marker.destroy();
      buffer.linterUI.markerMap.clear();

      ui.render({ added: [], removed: [], messages: [original] });
      assert.equal(buffer.linterUI.markerMap.size, 1);
      assert.ok(rendered(".linter-text.hint").length > 0);
    });

    it("projects the standing messages onto a buffer patched after the publish", async () => {
      // A notebook cell editor is built after its diagnostics arrived —
      // restored windows, undo rebuilding a cell — and the registry reports
      // no change, so no render would ever reach the new buffer without the
      // patch-time catch-up.
      const targets = [];
      const original = message({
        location: {
          file: "/notebook.ipynb",
          cell: 1,
          position: [
            [0, 6],
            [0, 12],
          ],
        },
      });
      normalizeMessages("spec", [original], { markerInvalidation: "never" });
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => targets.map((target) => ({ buffer: target })),
      });
      ui.render({ added: [original], removed: [], messages: [original] });

      const lateEditor = buildVisibleEditor();
      targets.push(lateEditor.getBuffer());
      await Promise.resolve();

      assert.equal(lateEditor.getBuffer().linterUI.messages.length, 1);
      assert.equal(lateEditor.getBuffer().linterUI.markerMap.size, 1);
      assert.ok(renderEditor(lateEditor).length > 0);
    });

    it("rebuilds markers a whole-buffer replace dragged out of place", () => {
      buffer.setText("line0\nconst unused = 1;\n");
      const original = message({
        location: {
          file: "/notebook.ipynb",
          cell: 1,
          position: [
            [1, 6],
            [1, 12],
          ],
        },
      });
      normalizeMessages("spec", [original], { markerInvalidation: "never" });
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }],
      });
      ui.render({ added: [original], removed: [], messages: [original] });
      assert.equal(buffer.linterUI.markerMap.values().next().value[0].getRange().start.row, 1);

      // What a notebook undo does: the whole source arrives as one setText,
      // dragging every tracked marker to the splice edge while the message
      // set stays byte-identical.
      buffer.setText("changed\nanother\nconst unused = 1;\n");

      assert.equal(buffer.linterUI.markerMap.size, 1);
      const range = buffer.linterUI.markerMap.values().next().value[0].getRange();
      assert.equal(range.start.row, 1);
      assert.equal(range.start.column, 6);
    });

    it("deletes the registry-owned message when a projected marker is invalidated", () => {
      const original = message();
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }],
      });
      ui.onDeleteMessages = mock.fn();
      publish([original]);

      editor.setTextInBufferRange(
        [
          [0, 7],
          [0, 7],
        ],
        "x",
      );
      ui.flushPendingDeletions();

      assert.ok(
        ui.onDeleteMessages.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [[original]]),
        ),
      );
    });
  });

  // One edit invalidates every marker it touched, and the buffer reports them
  // one at a time. Asking for each deletion separately re-runs the whole render
  // pipeline once per message, which is what makes deleting a block of lines in
  // a heavily linted file stall.
  describe("batching invalidated markers", () => {
    it("keeps bulk edits on the batched path and retires only touched diagnostics", async () => {
      editor.setText(Array.from({ length: 100 }, () => "const value = 1;\n").join(""));
      const messages = [
        message({
          excerpt: "touched",
          tags: ["unnecessary"],
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [0, 0],
              [0, 5],
            ],
          },
        }),
        message({
          excerpt: "shifted",
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [50, 6],
              [50, 11],
            ],
          },
        }),
      ];
      ui.onDeleteMessages = mock.fn();
      publish(messages);
      const touched = buffer.linterUI.markerMap.get(messages[0].key);
      const shifted = buffer.linterUI.markerMap.get(messages[1].key)[0];
      mock.method(buffer, "setTextInRange");
      buffer.setTextInIndependentRanges(
        Array.from({ length: 100 }, (_, row) => ({
          range: [
            [row, 0],
            [row, 0],
          ],
          text: "# ",
        })),
      );
      assert.equal(buffer.setTextInRange.mock.callCount(), 0);
      assert.equal(
        touched.every((marker) => marker.isDestroyed()),
        true,
      );
      assert.equal(shifted.isValid(), true);
      assert.deepEqual(shifted.getRange().serialize(), [
        [50, 8],
        [50, 13],
      ]);
      await Promise.resolve();
      assert.equal(ui.onDeleteMessages.mock.callCount(), 1);
      assert.deepEqual(ui.onDeleteMessages.mock.calls[0].arguments[0], [messages[0]]);
    });

    it("hides invalid anchors from diagnostic lookup before the transaction ends", () => {
      const diagnostic = message();
      publish([diagnostic]);
      buffer.transact(() => {
        buffer.insert([0, 7], "x");
        assert.deepEqual(ui.getMessagesAtPosition(editor, [0, 8]), []);
      });
    });

    it("uses a narrow native index query for an ordinary edit", () => {
      const messages = [
        message(),
        message({
          excerpt: "other row",
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [1, 0],
              [1, 6],
            ],
          },
        }),
      ];
      publish(messages);
      const unrelated = buffer.linterUI.markerMap.get(messages[1].key)[0];
      const layer = buffer.linterUI.severityLayers.hint;
      mock.method(layer, "findMarkers");
      buffer.insert([0, 7], "x");
      const invalidQueries = layer.findMarkers.mock.calls
        .map((call) => call.arguments)
        .filter(([query]) => query.valid === false);
      assert.equal(invalidQueries.length, 1);
      assert.deepEqual(invalidQueries[0][0].intersectsRange.serialize(), [
        [0, 7],
        [0, 8],
      ]);
      assert.equal(unrelated.isDestroyed(), false);
    });

    it("asks for every message an edit invalidated in one call", async () => {
      const messages = [
        message({ excerpt: "one" }),
        message({
          excerpt: "two",
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [1, 0],
              [1, 6],
            ],
          },
        }),
      ];
      ui.onDeleteMessages = mock.fn();
      publish(messages);
      assert.equal(buffer.linterUI.markerMap.size, 2);

      // One edit spanning both messages, so both markers invalidate together.
      buffer.setTextInRange(
        [
          [0, 0],
          [1, 9],
        ],
        "",
      );
      await Promise.resolve();

      assert.equal(ui.onDeleteMessages.mock.callCount(), 1);
      assert.deepEqual(
        ui.onDeleteMessages.mock.calls[0].arguments[0].map((m) => m.excerpt).sort(),
        ["one", "two"],
      );
    });

    it("drops queued deletions when the UI is disposed before the flush", async () => {
      const deleted = [];
      ui.onDeleteMessages = (list) => deleted.push(...list);
      publish([message()]);

      buffer.setTextInRange(
        [
          [0, 0],
          [0, 17],
        ],
        "",
      );
      ui.dispose();
      ui = null;
      await Promise.resolve();

      assert.deepEqual(deleted, []);
    });
  });

  // Every spec above carries a `location.buffer`, which short-circuits the
  // matching. A provider that reports only a path — every language server does
  // — goes through the branch below instead.
  describe("matching a message to a buffer by path", () => {
    const windows = process.platform === "win32";
    const byPath = (file) => ({
      severity: "error",
      excerpt: "reported by path",
      location: {
        file,
        position: [
          [0, 6],
          [0, 12],
        ],
      },
    });

    it("finds the buffer when the provider spells the path its own way", () => {
      // Pyright and tsserver answer with a lowercase drive letter for the
      // `C:\…` they were handed. It is the same file, and it has to be treated
      // as one, or the message is stored and never shown.
      buffer.setPath(windows ? "C:\\project\\main.py" : "/project/main.py");
      publish([byPath(windows ? "c:/project/main.py" : "/project/main.py")]);
      assert.deepEqual(
        ui.getCurrentMessages().map((m) => m.excerpt),
        ["reported by path"],
      );
    });

    it("still keeps a different file apart", () => {
      buffer.setPath(windows ? "C:\\project\\main.py" : "/project/main.py");
      publish([byPath(windows ? "C:\\project\\other.py" : "/project/other.py")]);
      assert.deepEqual(ui.getCurrentMessages(), []);
    });

    it("reconciles path diagnostics after a rename without another publication", async () => {
      const oldFile = byPath(windows ? "C:\\project\\old.py" : "/project/old.py");
      const newFile = byPath(windows ? "C:\\project\\new.py" : "/project/new.py");
      const direct = message();
      buffer.setPath(oldFile.location.file);
      publish([oldFile, newFile, direct]);
      await Promise.resolve();
      const marker = buffer.linterUI.markerMap.get(direct.key)[0];
      assert.equal(buffer.linterUI.markerMap.has(oldFile.key), true);

      buffer.setPath(newFile.location.file);
      await Promise.resolve();
      assert.equal(buffer.linterUI.markerMap.get(direct.key)[0], marker);
      assert.equal(buffer.linterUI.markerMap.has(oldFile.key), false);
      assert.equal(buffer.linterUI.markerMap.has(newFile.key), true);
    });
  });

  describe("dispose", () => {
    it("destroys both axes of layers", () => {
      const severityLayer = buffer.linterUI.severityLayers.hint;
      const tagLayer = buffer.linterUI.tagLayers.deprecated;
      ui.dispose();
      ui = null;
      assert.equal(severityLayer.isDestroyed(), true);
      assert.equal(tagLayer.isDestroyed(), true);
      assert.equal(buffer.linterUI, undefined);
    });
  });
});
