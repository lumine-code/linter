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
    LinterUI = require("../lib/linter-ui");
    ({ normalizeMessages } = require("../lib/helpers"));
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("const unused = 1;\nlegacy();\n");
    const element = lumine.views.getView(editor);
    element.style.height = "600px";
    element.style.width = "800px";
    jasmine.attachToDOM(element);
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
      expect(Object.keys(buffer.linterUI.severityLayers)).toEqual([
        "error",
        "warning",
        "info",
        "hint",
      ]);
      expect(Object.keys(buffer.linterUI.tagLayers)).toEqual(["unnecessary", "deprecated"]);
    });
  });

  describe("indexed diagnostic ownership", () => {
    for (const prepared of [false, true]) {
      it(`reanchors overlapping snapshot keys after newline edits (${prepared ? "prepared" : "sync"})`, async () => {
        const MessageRegistry = require("../lib/message-registry");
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
            expect(ui.getMessagesAtPosition(editor, [row, 2]).length).toBe(1);
            for (const layer of [
              buffer.linterUI.severityLayers.hint,
              buffer.linterUI.tagLayers.unnecessary,
            ]) {
              expect(
                layer.findMarkers({
                  intersectsRange: [
                    [row, 1],
                    [row, 4],
                  ],
                }).length,
              ).toBe(1);
            }
          }
          expect(buffer.linterUI.markerMap.size).toBe(rows.length);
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
      const reads = spyOn(layer, "getMarkerRange").and.callThrough();
      original.lspDiagnostic = { data: { version: 2 } };

      ui.render({ added: [], removed: [], updated: [original], messages: [original] });

      // Object matchers eagerly pretty-print diagnostics and invoke their live
      // getters even when the assertion passes. Capture the publication first.
      const rangeReads = reads.calls.count();
      expect(rangeReads).toBe(0);
      expect(buffer.linterUI.markerMap.get(original.key)[0]).toBe(marker);
      expect(buffer.linterUI.markerMessages.get(marker.id).message).toBe(original);
      expect(ui.getMessagesAtPosition(editor, [0, 8])[0].lspDiagnostic.data.version).toBe(2);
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
      expect(target.linterUI.hasProjectedMessages).toBe(true);
      expect(target.linterUI.indexRowsOrdered).toBeNull();
      late.setCursorBufferPosition([0, 0]);
      expect(ui.getNextMessage().excerpt).toBe("first");
      expect(target.linterUI.indexRowsOrdered).toBe(false);
    });

    it("rebinds metadata replacements to their existing live anchor and deletes the latest origin", async () => {
      const original = message();
      publish([original]);
      const marker = buffer.linterUI.markerMap.get(original.key)[0];
      buffer.insert([0, 0], "xx");
      const replacement = message({ solutions: [] });
      normalizeMessages("spec", [replacement]);
      expect(replacement.key).toBe(original.key);
      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement] });
      expect(buffer.linterUI.markerMap.get(replacement.key)[0]).toBe(marker);
      expect(buffer.linterUI.markerMessages.get(marker.id).message).toBe(replacement);
      expect(replacement.location.displayRange.start.column).toBe(8);
      expect(typeof Object.getOwnPropertyDescriptor(original.location, "displayRange").get).toBe(
        "undefined",
      );
      editor.setCursorBufferPosition([0, 9]);
      expect(ui.getCurrentMessage()).toBe(replacement);
      ui.onDeleteMessages = jasmine.createSpy("delete");
      buffer.delete([
        [0, 8],
        [0, 10],
      ]);
      await Promise.resolve();
      expect(ui.onDeleteMessages).toHaveBeenCalledOnceWith([replacement]);
    });

    it("rebuilds a retained key when its marker invalidation policy changes", () => {
      const original = message();
      normalizeMessages("spec", [original], { markerInvalidation: "never" });
      ui.render({ added: [original], removed: [], messages: [original] });
      const marker = buffer.linterUI.markerMap.get(original.key)[0];
      const replacement = message();
      normalizeMessages("spec", [replacement], { markerInvalidation: "touch" });
      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement] });
      expect(marker.isDestroyed()).toBe(true);
      expect(buffer.linterUI.markerMap.get(replacement.key)[0].getInvalidationStrategy()).toBe(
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
      expect(found).toEqual([first, duplicate, other]);
      expect(buffer.linterUI.unmarkedMessages.length).toBe(2);
    });

    it("updates indexed and static lookup immediately when the large-file threshold changes", () => {
      const diagnostic = message();
      publish([diagnostic]);
      editor.setCursorBufferPosition([0, 8]);
      lumine.config.set("linter.largeFileLineCount", 1);
      expect(buffer.linterUI.markerMap.size).toBe(0);
      expect(ui.getCurrentMessage()).toBe(diagnostic);
      lumine.config.set("linter.largeFileLineCount", 20000);
      expect(buffer.linterUI.markerMap.size).toBe(1);
      expect(buffer.linterUI.unmarkedMessages).toEqual([]);
      expect(ui.getCurrentMessage()).toBe(diagnostic);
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
      const reads = spyOn(layer, "getMarkerRange").and.callThrough();
      const replacement = message({ solutions: [] });
      normalizeMessages("spec", [replacement]);
      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement, other] });
      expect(reads).not.toHaveBeenCalled();
      expect(otherEditor.getBuffer().linterUI.messages).toEqual([other]);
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
      const filter = spyOn(messages, "filter").and.callThrough();
      const unrelated = spyOn(buffer, "batchMarkerLayerUpdates").and.callThrough();
      for (const target of targets) ui.patchEditor(target);
      await Promise.resolve();

      expect(filter).not.toHaveBeenCalled();
      for (const [index, target] of targets.entries()) {
        expect(target.getBuffer().linterUI.messages).toEqual([direct[index]]);
        expect(target.getBuffer().linterUI.markerMap.size).toBe(1);
      }
      targets[0].setText("const unused = 2;");
      expect(targets[0].getBuffer().linterUI.markerMap.size).toBe(1);
      expect(unrelated).not.toHaveBeenCalled();
    });
  });

  describe("rendering", () => {
    it("decorates a hint with its severity class", () => {
      publish([message()]);
      const spans = rendered(".linter-text.hint");
      expect(spans.length).toBeGreaterThan(0);
    });

    // The severity marker and the tag marker cover the same range, and the
    // editor merges overlapping text decorations into ONE span carrying every
    // class. This is the assertion that pins the whole two-axis design.
    it("puts the severity class and the tag class on the same span", () => {
      publish([message({ tags: ["unnecessary"] })]);
      const spans = rendered(".linter-text.hint.linter-tag-unnecessary");
      expect(spans.length).toBe(1);
      expect(spans[0].textContent).toBe("unused");
    });

    it("carries both tags at once", () => {
      publish([message({ tags: ["unnecessary", "deprecated"] })]);
      const spans = rendered(".linter-text.hint.linter-tag-unnecessary.linter-tag-deprecated");
      expect(spans.length).toBe(1);
    });

    it("tags nothing when the message has no tags", () => {
      publish([message()]);
      const tagged = rendered("[class*='linter-tag-']");
      expect(tagged.length).toBe(0);
    });

    it("decorates a non-empty range that ends exactly at EOF", () => {
      editor.setText("const unused");
      publish([message()]);

      const spans = rendered(".linter-text.hint");
      expect(spans.length).toBe(1);
      expect(spans[0].textContent).toBe("unused");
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
      expect(spans.length).toBe(1);
      expect(spans[0].textContent).toBe("const unused");
    });

    // Tags decorate text only; the gutter dot carries the severity alone.
    it("never puts a tag class in the gutter", () => {
      publish([message({ tags: ["deprecated"] })]);
      const gutter = rendered(".linter-line-number[class*='linter-tag-']");
      expect(gutter.length).toBe(0);
    });
  });

  describe("marker bookkeeping", () => {
    const markersFor = (msg) => buffer.linterUI.markerMap.get(msg.key);

    it("tracks one marker per message plus one per tag", () => {
      const plain = message();
      const one = message({ tags: ["unnecessary"], excerpt: "one" });
      const both = message({ tags: ["unnecessary", "deprecated"], excerpt: "both" });
      publish([plain, one, both]);
      expect(markersFor(plain).length).toBe(1);
      expect(markersFor(one).length).toBe(2);
      expect(markersFor(both).length).toBe(3);
    });

    it("collects the tag markers when a message loses its tags", () => {
      const tagged = message({ tags: ["deprecated"] });
      publish([tagged]);
      expect(buffer.linterUI.tagLayers.deprecated.getMarkerCount()).toBe(1);

      const plain = message();
      normalizeMessages("spec", [plain]);
      expect(plain.key).not.toBe(tagged.key);
      ui.render({ added: [plain], removed: [tagged], messages: [plain] });

      expect(buffer.linterUI.tagLayers.deprecated.getMarkerCount()).toBe(0);
      expect(buffer.linterUI.markerMap.size).toBe(1);
    });

    // Validation is skipped outside dev mode on two of the three intake paths,
    // so an out-of-model severity reaches updateMarkers in a release build. It
    // used to throw here and take the whole render down with it.
    it("skips a severity outside the model without throwing", () => {
      const bogus = { ...message({ excerpt: "bogus" }), severity: "boom" };
      const good = message();
      expect(() => publish([bogus, good])).not.toThrow();
      expect(buffer.linterUI.markerMap.has(bogus.key)).toBe(false);
      expect(markersFor(good).length).toBe(1);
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

      expect(markers.every((marker) => marker.isValid())).toBe(true);
      expect(buffer.linterUI.markerMap.get(tracked.key)).toBe(markers);
      expect(tracked.location.displayRange).toEqual(markers[0].getRange());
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

      expect(marker.isValid()).toBe(true);
      expect(marker.getRange()).toEqual([
        [1, 6],
        [1, 12],
      ]);
      expect(tracked.location.position).toEqual([
        [0, 6],
        [0, 12],
      ]);
      expect(tracked.location.displayRange).toEqual(marker.getRange());

      editor.setCursorBufferPosition([1, 8]);
      expect(ui.getCurrentMessage()).toBe(tracked);
      const scrollRequests = [];
      const subscription = editor.onDidRequestAutoscroll((request) => scrollRequests.push(request));
      lumine.config.set("editor.scrollZone", [20, 80]);
      ui.revealMessage(tracked);
      expect(editor.getCursorBufferPosition()).toEqual([1, 6]);
      expect(scrollRequests.map((request) => request.options.mode)).toEqual([[20, 80]]);

      lumine.config.set("editor.scrollZone", [30]);
      ui.revealMessage(tracked);
      expect(scrollRequests.at(-1).options.mode).toEqual([30, 30]);
      subscription.dispose();
    });

    it("does not read an unrelated diagnostic's display range while typing", () => {
      const tracked = message();
      publish([tracked]);
      const readRange = spyOnProperty(tracked.location, "displayRange", "get").and.callThrough();

      buffer.insert([1, 0], "x");

      expect(readRange).not.toHaveBeenCalled();
      expect(tracked.location.displayRange).toEqual([
        [0, 6],
        [0, 12],
      ]);
      expect(readRange).toHaveBeenCalledTimes(1);
    });

    it("freezes the live range when the UI releases its marker", () => {
      const tracked = message();
      publish([tracked]);
      buffer.insert([0, 0], "prefix\n");

      ui.dispose();
      ui = null;

      expect(Object.getOwnPropertyDescriptor(tracked.location, "displayRange").get).toBeUndefined();
      expect(tracked.location.displayRange).toEqual([
        [1, 6],
        [1, 12],
      ]);
    });

    it("rebuilds classic diagnostics after a whole-buffer replace without retiring them", async () => {
      const tracked = message({ tags: ["unnecessary"] });
      ui.onDeleteMessages = jasmine.createSpy("onDeleteMessages");
      publish([tracked]);
      const previous = markersFor(tracked);

      buffer.setText("const unused = 2;\nanother();\n");
      await Promise.resolve();

      expect(ui.onDeleteMessages).not.toHaveBeenCalled();
      expect(markersFor(tracked)).not.toBe(previous);
      expect(markersFor(tracked).every((marker) => marker.isValid())).toBe(true);
      expect(tracked.location.displayRange).toEqual([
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

      expect(markers.every((marker) => marker.isValid())).toBe(true);
      expect(markers.map((marker) => marker.getRange().serialize())).toEqual([
        [
          [0, 0],
          [0, 12],
        ],
        [
          [0, 0],
          [0, 12],
        ],
      ]);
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

      expect(markers.every((marker) => !marker.isValid())).toBe(true);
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
      expect(buffer.linterUI.markerMap.size).toBe(1);

      buffer.append(`${longLine}\n`);
      publish([onRow("after growing", 1)]);

      expect(buffer.linterUI.isLargeFile).toBe(true);
      // Including whatever was decorated while it was small enough: nothing
      // maintains those markers from here.
      expect(buffer.linterUI.markerMap.size).toBe(0);
    });

    it("decorates everything it holds once the buffer is small again", () => {
      buffer.append(`${longLine}\n`);
      const first = message({ excerpt: "while large" });
      publish([first]);
      expect(buffer.linterUI.isLargeFile).toBe(true);
      expect(buffer.linterUI.markerMap.size).toBe(0);

      buffer.deleteRow(2);
      const second = onRow("while small", 1);
      normalizeMessages("spec", [second]);
      ui.render({ added: [second], removed: [], messages: [first, second] });

      expect(buffer.linterUI.isLargeFile).toBe(false);
      // Both of them: the one published while it was too large was never
      // decorated, so it is new here too.
      expect(buffer.linterUI.markerMap.size).toBe(2);
    });

    it("measures again when the threshold changes", () => {
      buffer.append(`${"x".repeat(600)}\n`);
      publish([message()]);
      expect(buffer.linterUI.isLargeFile).toBe(false);

      lumine.config.set("linter.longLineLength", 500);
      publish([onRow("after the setting changed", 1)]);

      expect(buffer.linterUI.isLargeFile).toBe(true);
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
      expect(buffersOf()).toEqual([buffer]);

      split.destroy();

      expect(buffersOf()).toEqual([buffer]);
      expect(buffer.linterUI).toBeDefined();
    });

    it("retires the buffer's layers with the last editor showing it", () => {
      const other = lumine.workspace.buildTextEditor();
      const otherBuffer = other.getBuffer();
      ui.patchEditor(other);
      const layer = otherBuffer.linterUI.severityLayers.error;
      expect(buffersOf().length).toBe(2);

      other.destroy();

      expect(buffersOf()).toEqual([buffer]);
      expect(otherBuffer.linterUI).toBeUndefined();
      expect(layer.isDestroyed()).toBe(true);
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

        expect(otherBuffer.linterUI.severityLayers.error.isDestroyed()).toBe(false);
        expect(buffersOf().length).toBe(2);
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
      jasmine.attachToDOM(element);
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

      expect(ui.getMarkerMessages(messages)).toBe(messages);

      ui.addItemAdapter({ getMarkerLocationsForMessage: () => [{ buffer }] });
      expect(ui.getMarkerMessages(messages)).not.toBe(messages);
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

      expect(renderEditor(editor).length).toBeGreaterThan(0);
      expect(renderEditor(splitEditor).length).toBeGreaterThan(0);
      expect(ui.allMessages).toEqual([original]);
      expect(original.location.buffer).toBe(originalBuffer);
      expect(buffer.linterUI.messages.length).toBe(1);
      expect(splitBuffer.linterUI.messages.length).toBe(1);
      expect(buffer.linterUI.messages[0].location.buffer).toBe(buffer);
      expect(splitBuffer.linterUI.messages[0].location.buffer).toBe(splitBuffer);
      expect(buffer.linterUI.messages[0].location.displayRange).toBeDefined();
      expect(splitBuffer.linterUI.messages[0].location.displayRange).toBeDefined();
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

      expect(buffer.linterUI.markerMap.size).toBe(0);
      expect(splitBuffer.linterUI.markerMap.size).toBe(0);
      expect(buffer.linterUI.messages).toEqual([]);
      expect(splitBuffer.linterUI.messages).toEqual([]);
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
      expect(buffer.linterUI.markerMap.size).toBe(1);

      // An edit inside the marker range — what typing or an undo does.
      editor.setTextInBufferRange(
        [
          [0, 8],
          [0, 8],
        ],
        "x",
      );
      expect(buffer.linterUI.markerMap.size).toBe(1);
      expect(buffer.linterUI.markerMap.values().next().value[0].isDestroyed()).toBe(false);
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
      expect(buffer.linterUI.markerMap.size).toBe(1);

      // Whatever desyncs the map from the current set — a transient
      // projection failure, an external teardown — the next render with no
      // added or removed messages must repair it.
      for (const markers of buffer.linterUI.markerMap.values())
        for (const marker of markers) marker.destroy();
      buffer.linterUI.markerMap.clear();

      ui.render({ added: [], removed: [], messages: [original] });
      expect(buffer.linterUI.markerMap.size).toBe(1);
      expect(rendered(".linter-text.hint").length).toBeGreaterThan(0);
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

      expect(lateEditor.getBuffer().linterUI.messages.length).toBe(1);
      expect(lateEditor.getBuffer().linterUI.markerMap.size).toBe(1);
      expect(renderEditor(lateEditor).length).toBeGreaterThan(0);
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
      expect(buffer.linterUI.markerMap.values().next().value[0].getRange().start.row).toBe(1);

      // What a notebook undo does: the whole source arrives as one setText,
      // dragging every tracked marker to the splice edge while the message
      // set stays byte-identical.
      buffer.setText("changed\nanother\nconst unused = 1;\n");

      expect(buffer.linterUI.markerMap.size).toBe(1);
      const range = buffer.linterUI.markerMap.values().next().value[0].getRange();
      expect(range.start.row).toBe(1);
      expect(range.start.column).toBe(6);
    });

    it("deletes the registry-owned message when a projected marker is invalidated", () => {
      const original = message();
      ui.addItemAdapter({
        getMarkerLocationsForMessage: () => [{ buffer }],
      });
      ui.onDeleteMessages = jasmine.createSpy("onDeleteMessages");
      publish([original]);

      editor.setTextInBufferRange(
        [
          [0, 7],
          [0, 7],
        ],
        "x",
      );
      ui.flushPendingDeletions();

      expect(ui.onDeleteMessages).toHaveBeenCalledWith([original]);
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
      ui.onDeleteMessages = jasmine.createSpy("onDeleteMessages");
      publish(messages);
      const touched = buffer.linterUI.markerMap.get(messages[0].key);
      const shifted = buffer.linterUI.markerMap.get(messages[1].key)[0];
      spyOn(buffer, "setTextInRange").and.callThrough();
      buffer.setTextInIndependentRanges(
        Array.from({ length: 100 }, (_, row) => ({
          range: [
            [row, 0],
            [row, 0],
          ],
          text: "# ",
        })),
      );
      expect(buffer.setTextInRange).not.toHaveBeenCalled();
      expect(touched.every((marker) => marker.isDestroyed())).toBe(true);
      expect(shifted.isValid()).toBe(true);
      expect(shifted.getRange()).toEqual([
        [50, 8],
        [50, 13],
      ]);
      await Promise.resolve();
      expect(ui.onDeleteMessages.calls.count()).toBe(1);
      expect(ui.onDeleteMessages.calls.argsFor(0)[0]).toEqual([messages[0]]);
    });

    it("hides invalid anchors from diagnostic lookup before the transaction ends", () => {
      const diagnostic = message();
      publish([diagnostic]);
      buffer.transact(() => {
        buffer.insert([0, 7], "x");
        expect(ui.getMessagesAtPosition(editor, [0, 8])).toEqual([]);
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
      spyOn(layer, "findMarkers").and.callThrough();
      buffer.insert([0, 7], "x");
      const invalidQueries = layer.findMarkers.calls
        .allArgs()
        .filter(([query]) => query.valid === false);
      expect(invalidQueries.length).toBe(1);
      expect(invalidQueries[0][0].intersectsRange).toEqual([
        [0, 7],
        [0, 8],
      ]);
      expect(unrelated.isDestroyed()).toBe(false);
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
      ui.onDeleteMessages = jasmine.createSpy("onDeleteMessages");
      publish(messages);
      expect(buffer.linterUI.markerMap.size).toBe(2);

      // One edit spanning both messages, so both markers invalidate together.
      buffer.setTextInRange(
        [
          [0, 0],
          [1, 9],
        ],
        "",
      );
      await Promise.resolve();

      expect(ui.onDeleteMessages.calls.count()).toBe(1);
      expect(
        ui.onDeleteMessages.calls
          .argsFor(0)[0]
          .map((m) => m.excerpt)
          .sort(),
      ).toEqual(["one", "two"]);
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

      expect(deleted).toEqual([]);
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
      expect(ui.getCurrentMessages().map((m) => m.excerpt)).toEqual(["reported by path"]);
    });

    it("still keeps a different file apart", () => {
      buffer.setPath(windows ? "C:\\project\\main.py" : "/project/main.py");
      publish([byPath(windows ? "C:\\project\\other.py" : "/project/other.py")]);
      expect(ui.getCurrentMessages()).toEqual([]);
    });

    it("reconciles path diagnostics after a rename without another publication", async () => {
      const oldFile = byPath(windows ? "C:\\project\\old.py" : "/project/old.py");
      const newFile = byPath(windows ? "C:\\project\\new.py" : "/project/new.py");
      const direct = message();
      buffer.setPath(oldFile.location.file);
      publish([oldFile, newFile, direct]);
      await Promise.resolve();
      const marker = buffer.linterUI.markerMap.get(direct.key)[0];
      expect(buffer.linterUI.markerMap.has(oldFile.key)).toBeTrue();

      buffer.setPath(newFile.location.file);
      await Promise.resolve();
      expect(buffer.linterUI.markerMap.get(direct.key)[0]).toBe(marker);
      expect(buffer.linterUI.markerMap.has(oldFile.key)).toBeFalse();
      expect(buffer.linterUI.markerMap.has(newFile.key)).toBeTrue();
    });
  });

  describe("dispose", () => {
    it("destroys both axes of layers", () => {
      const severityLayer = buffer.linterUI.severityLayers.hint;
      const tagLayer = buffer.linterUI.tagLayers.deprecated;
      ui.dispose();
      ui = null;
      expect(severityLayer.isDestroyed()).toBe(true);
      expect(tagLayer.isDestroyed()).toBe(true);
      expect(buffer.linterUI).toBeUndefined();
    });
  });
});
