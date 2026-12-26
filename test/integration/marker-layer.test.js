const { describe, beforeEach, afterEach, mock, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable, Disposable } = require("lumine");
const path = require("path");
const fs = require("fs");
const os = require("os");
const markerLayer = require("../../lib/marker-layer");

// The hub's rule, mirrored: Windows treats `/` and `\` as one separator and is
// case-insensitive, so a message and a buffer naming the same file must compare
// equal. The real one is handed over on `attach`.
const normalizePath = (filePath) =>
  typeof filePath === "string" && process.platform === "win32"
    ? filePath.replace(/\\/g, "/").toLowerCase()
    : filePath;

describe("linter marker layer", () => {
  let workspaceElement, editor, editorPath, tempDir;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    workspaceElement = lumine.views.getView(lumine.workspace);
    globalThis.attachToDOM(workspaceElement);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "linter-marker-"));
    editorPath = path.join(tempDir, "sample.js");
    fs.writeFileSync(editorPath, Array(30).fill("lorem ipsum").join("\n"));
    editor = await lumine.workspace.open(editorPath);
    // The harness keeps one config for the whole window, so without this a spec
    // that enables hints leaves them enabled for every spec after it -- and the
    // next `set(true)` would be a no-op that never reaches the observer.
    lumine.config.unset("linter.marker.showHints");
    // The suite never activates the package (activation hooks); the module is
    // driven directly, exactly as `activate()` in lib/main.js drives it.
    markerLayer.activate();
  });

  afterEach(() => {
    markerLayer.deactivate();
    try {
      // Retries because Windows keeps a directory non-empty until the last handle on a
      // child closes, and `force` swallows only ENOENT.
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // Windows can hold locks on freshly opened files; the OS cleans temp anyway.
    }
  });

  // `normalizedFile` is what the hub settles a message's path to and what every
  // consumer compares by, so a fixture without one is not a message the linter
  // could hand over.
  function message(severity, startRow, endRow, file = editorPath) {
    return {
      severity,
      location: {
        file,
        normalizedFile: normalizePath(file),
        position: {
          start: { row: startRow, column: 0 },
          end: { row: endRow, column: 5 },
        },
      },
    };
  }

  function createLayer(layerEditor, props = markerLayer.provideMarkerLayer()) {
    const layer = {
      editor: layerEditor,
      props,
      cache: new Map(),
      items: [],
      disposables: new CompositeDisposable(),
      update: mock.fn(),
    };
    // Attached the way the marker hub attaches it.
    props.initialize(layer);
    return layer;
  }

  describe("the internal linter.ui", () => {
    let ui;

    beforeEach(() => {
      ui = markerLayer.buildUI();
      ui.attach({ normalizePath });
    });

    it("matches the shape expected by the linter package", () => {
      assert.equal(typeof ui.name, "string");
      assert.equal(typeof ui.render, "function");
      assert.equal(typeof ui.attach, "function");
    });

    // A server answers with its own spelling of the path it was handed — a
    // lowercase drive letter for `C:\…` is the usual one. Compared raw, its
    // diagnostics marked nothing at all.
    it("marks a file the provider spelled differently", () => {
      // Only asserted on Windows: it is the platform where two spellings are
      // one file, and off it a different spelling is a different file.
      if (process.platform !== "win32") return;
      const layer = createLayer(editor);
      const spelling = editorPath
        .replace(/^[A-Za-z]:/, (drive) => drive.toLowerCase())
        .replace(/\\/g, "/");
      const messages = [message("error", 1, 1, spelling)];

      ui.render({ added: messages, removed: [], messages });

      assert.equal(layer.cache.get("data").length, 1);
    });

    it("stores rendered messages on the module", () => {
      const messages = [message("error", 1, 1)];
      ui.render({ added: messages, removed: [], messages });
      assert.equal(markerLayer.messages, messages);
    });

    it("pushes messages of the matching file into the linter layer", () => {
      const layer = createLayer(editor);

      const own = message("error", 2, 3);
      const foreign = message("warning", 5, 5, path.join(tempDir, "other.js"));
      ui.render({ added: [own, foreign], removed: [], messages: [own, foreign] });

      assert.deepEqual(layer.cache.get("data"), [own]);
      assert.notEqual(layer.update.mock.callCount(), 0);

      layer.disposables.dispose();
    });

    it("shares one grouped publication across editors displaying the same file", () => {
      const copy = editor.copy();
      const first = createLayer(editor);
      const second = createLayer(copy);
      const own = message("error", 2, 3);
      const foreign = message("warning", 5, 5, path.join(tempDir, "other.js"));
      const messages = [own, foreign];
      Object.defineProperty(messages, "filter", { value: mock.fn(Array.prototype.filter) });
      try {
        ui.render({ added: messages, removed: [], messages });

        assert.deepEqual(first.cache.get("data"), [own]);
        assert.equal(second.cache.get("data"), first.cache.get("data"));
        assert.equal(first.update.mock.callCount(), 1);
        assert.equal(second.update.mock.callCount(), 1);
        assert.equal(messages.filter.mock.callCount(), 0);
      } finally {
        first.disposables.dispose();
        second.disposables.dispose();
        copy.destroy();
      }
    });

    it("shares an untitled buffer's diagnostics only with its own splits", () => {
      const untitled = lumine.workspace.buildTextEditor();
      const split = untitled.copy();
      const other = lumine.workspace.buildTextEditor();
      const own = message("warning", 0, 0, null);
      own.location.buffer = untitled.getBuffer();
      const foreign = message("error", 0, 0, null);
      foreign.location.buffer = other.getBuffer();
      const messages = [own, foreign];
      ui.render({ added: messages, removed: [], messages });
      const first = createLayer(untitled);
      const second = createLayer(split);
      const unrelated = createLayer(other);
      try {
        assert.deepEqual(first.cache.get("data"), [own]);
        assert.equal(second.cache.get("data"), first.cache.get("data"));
        assert.deepEqual(unrelated.cache.get("data"), [foreign]);
        ui.render({ added: [], removed: [own], messages: [foreign] });
        assert.deepEqual(first.cache.get("data"), []);
        assert.equal(second.cache.get("data"), first.cache.get("data"));
        assert.equal(unrelated.update.mock.callCount(), 0);
      } finally {
        for (const layer of [first, second, unrelated]) layer.disposables.dispose();
        for (const target of [untitled, split, other]) target.destroy();
      }
    });

    it("switches path markers on rename while preserving the shared buffer markers", () => {
      const renamed = path.join(tempDir, "new.js");
      const direct = message("warning", 0, 0);
      direct.location.buffer = editor.getBuffer();
      const oldFile = message("error", 1, 1);
      const newFile = message("info", 2, 2, renamed);
      const messages = [direct, oldFile, newFile];
      const split = editor.copy();
      const first = createLayer(editor);
      const second = createLayer(split);
      try {
        ui.render({ added: messages, removed: [], messages });
        assert.deepEqual(first.cache.get("data"), [direct, oldFile]);
        assert.equal(second.cache.get("data"), first.cache.get("data"));
        editor.getBuffer().setPath(renamed);
        assert.deepEqual(first.cache.get("data"), [direct, newFile]);
        assert.equal(second.cache.get("data"), first.cache.get("data"));
      } finally {
        first.disposables.dispose();
        second.disposables.dispose();
        split.destroy();
      }
    });

    it("does not touch the layer when the patch concerns other files", () => {
      const layer = createLayer(editor);

      const foreign = message("warning", 5, 5, path.join(tempDir, "other.js"));
      ui.render({ added: [foreign], removed: [], messages: [foreign] });

      // The layer keeps the empty seed from initialize; the foreign patch
      // neither updates the data nor schedules a redraw.
      assert.deepEqual(layer.cache.get("data"), []);
      assert.equal(layer.update.mock.callCount(), 0);

      layer.disposables.dispose();
    });

    it("clears layer data when messages are removed", () => {
      const layer = createLayer(editor);

      const own = message("error", 2, 3);
      ui.render({ added: [own], removed: [], messages: [own] });
      assert.deepEqual(layer.cache.get("data"), [own]);

      ui.render({ added: [], removed: [own], messages: [] });
      assert.deepEqual(layer.cache.get("data"), []);

      layer.disposables.dispose();
    });

    it("refreshes updated message objects even when overview geometry is unchanged", () => {
      const layer = createLayer(editor);
      const original = message("warning", 2, 3);
      original.key = "same-diagnostic";
      ui.render({ added: [original], removed: [], messages: [original] });
      layer.props.getItems(layer);
      layer.update.mock.resetCalls();
      const replacement = message("warning", 2, 3);
      replacement.key = original.key;

      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement] });

      assert.deepEqual(layer.cache.get("data"), [replacement]);
      assert.equal(layer.update.mock.callCount(), 1);
      assert.equal(layer.props.getItems(layer), null);
      assert.equal(layer.cache.get("projection").get(original.key).message, replacement);
      layer.disposables.dispose();
    });

    it("ignores updated diagnostics belonging to other files", () => {
      const layer = createLayer(editor);
      const foreign = message("warning", 5, 5, path.join(tempDir, "other.js"));

      ui.render({ added: [], removed: [], updated: [foreign], messages: [foreign] });

      assert.deepEqual(layer.cache.get("data"), []);
      assert.equal(layer.update.mock.callCount(), 0);
      layer.disposables.dispose();
    });
  });

  describe("marker.layer service provider", () => {
    let provider;

    beforeEach(() => {
      // In the package the UI is registered before any layer can attach, so a
      // layer never sees the module without the hub's path rule.
      markerLayer.buildUI().attach({ normalizePath });
      provider = markerLayer.provideMarkerLayer();
    });

    it("describes the linter layer", () => {
      assert.equal(provider.name, "linter");
      assert.equal(provider.position, "left");
      assert.equal(provider.merge, true);
      assert.equal(provider.enabled, "linter.marker.enabled");
      assert.equal(provider.threshold, "linter.marker.threshold");
      assert.equal(typeof provider.initialize, "function");
      assert.equal(typeof provider.getItems, "function");
    });

    it("seeds the cache with current messages for the layer editor", () => {
      const own = message("error", 1, 1);
      const foreign = message("info", 2, 2, path.join(tempDir, "other.js"));
      markerLayer.messages = [own, foreign];

      const layer = createLayer(editor, provider);
      assert.deepEqual(layer.cache.get("data"), [own]);
      layer.disposables.dispose();
    });

    it("maps messages to raw markers with severity classes", () => {
      const layer = createLayer(editor, provider);
      layer.cache.set("data", [
        message("error", 4, 6),
        message("error", 2, 3),
        message("warning", 10, 10),
      ]);

      // Sorting and merging are left to the host.
      const items = provider.getItems(layer);
      assert.deepEqual(items, [
        { row: 4, end: 6, cls: "error" },
        { row: 2, end: 3, cls: "error" },
        { row: 10, end: 10, cls: "warning" },
      ]);

      layer.disposables.dispose();
    });

    it("projects the live diagnostic range after edits move it", () => {
      const layer = createLayer(editor, provider);
      const tracked = message("warning", 2, 3);
      tracked.location.displayRange = {
        start: { row: 5, column: 0 },
        end: { row: 6, column: 5 },
      };
      layer.cache.set("data", [tracked]);

      assert.deepEqual(provider.getItems(layer), [{ row: 5, end: 6, cls: "warning" }]);

      layer.disposables.dispose();
    });

    it("drops hint messages by default", () => {
      const layer = createLayer(editor, provider);
      layer.cache.set("data", [message("error", 1, 1), message("hint", 4, 4)]);

      assert.deepEqual(provider.getItems(layer), [{ row: 1, end: 1, cls: "error" }]);

      layer.disposables.dispose();
    });

    it("maps hint messages once they are enabled", () => {
      lumine.config.set("linter.marker.showHints", true);
      const layer = createLayer(editor, provider);
      layer.cache.set("data", [message("error", 1, 1), message("hint", 4, 4)]);

      assert.deepEqual(provider.getItems(layer), [
        { row: 1, end: 1, cls: "error" },
        { row: 4, end: 4, cls: "hint" },
      ]);

      layer.disposables.dispose();
    });

    it("re-runs the layer when the hint setting is toggled", () => {
      const layer = createLayer(editor, provider);
      assert.equal(layer.update.mock.callCount(), 0);

      lumine.config.set("linter.marker.showHints", true);
      assert.notEqual(layer.update.mock.callCount(), 0);

      layer.disposables.dispose();
    });

    it("returns no items without cached data", () => {
      const layer = createLayer(editor, provider);
      layer.cache.clear();
      assert.deepEqual(provider.getItems(layer), []);
      layer.disposables.dispose();
    });

    describe("cached screen projection", () => {
      let layer;

      beforeEach(() => {
        layer = createLayer(editor, provider);
      });

      afterEach(() => layer.disposables.dispose());

      function tracked(row, key = `row-${row}`) {
        const result = message("warning", row, row);
        result.key = key;
        const marker = editor.getBuffer().markRange(result.location.position, {
          invalidate: "never",
          exclusive: true,
        });
        Object.defineProperty(result.location, "displayRange", {
          configurable: true,
          get: () => marker.getRange(),
        });
        layer.disposables.add(new Disposable(() => marker.destroy()));
        return result;
      }

      function exactItems(messages) {
        return messages.map((entry) => {
          const range = entry.location.displayRange || entry.location.position;
          const start = editor.screenPositionForBufferPosition(range.start).row;
          const end = editor.screenPositionForBufferPosition(range.end).row;
          return { row: Math.min(start, end), end: Math.max(start, end), cls: entry.severity };
        });
      }

      // Direct provider calls do not run the hub's assignment to layer.items.
      // A null return keeps its previous raw output; the provider's saved
      // projection remains available to assert against an exact conversion.
      function currentItems() {
        return provider.getItems(layer) ?? layer.cache.get("rendered").items;
      }

      it("skips an unchanged snapshot without filtering or projecting it again", () => {
        const messages = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        Object.defineProperty(messages, "filter", { value: mock.fn(Array.prototype.filter) });
        mock.method(editor, "screenPositionForBufferPosition");

        assert.equal(provider.getItems(layer), null);

        assert.equal(messages.filter.mock.callCount(), 0);
        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 0);
      });

      it("keeps an empty snapshot after its initial clear", () => {
        assert.deepEqual(provider.getItems(layer), []);
        assert.equal(provider.getItems(layer), null);
      });

      it("retains projected diagnostics when syntax only repaints their rows", () => {
        layer.cache.set("data", [tracked(2), tracked(10), tracked(20)]);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");
        const { Range } = require("lumine");
        editor.displayLayer.emitter.emit("did-change", [
          {
            oldRange: new Range([0, 0], [40, 0]),
            newRange: new Range([0, 0], [40, 0]),
            origin: "highlight",
          },
        ]);
        assert.equal(provider.getItems(layer), null);
        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 0);
      });

      it("reuses unchanged diagnostics recreated by a provider", () => {
        const first = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", first);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");
        const replacements = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", replacements);

        const result = provider.getItems(layer);

        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 0);
        assert.equal(result, null);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems(replacements));
        assert.equal(
          layer.cache.get("projection").get(replacements[0].key).message,
          replacements[0],
        );
      });

      it("reuses a repeated snapshot before its replacement gets an inline marker", () => {
        const original = tracked(10);
        layer.cache.set("data", [original]);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");
        const replacement = message("warning", 10, 10);
        replacement.key = original.key;
        layer.cache.set("data", [replacement]);

        const result = provider.getItems(layer);

        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 0);
        assert.equal(result, null);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems([replacement]));
      });

      it("projects only diagnostics on the wrapped row being edited", () => {
        editor.getBuffer().setTextInRange(
          [
            [10, 0],
            [10, 11],
          ],
          "x".repeat(30),
        );
        editor.displayLayer.reset({ softWrapColumn: 20 });
        const messages = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");

        editor.getBuffer().insert([10, 0], "xx");
        const result = provider.getItems(layer);

        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 2);
        assert.equal(result, null);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems(messages));
      });

      it("replays disjoint changes within a transaction and later changes in order", () => {
        const messages = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);

        editor.getBuffer().transact(() => {
          editor.getBuffer().insert([5, 0], "\n");
          editor.getBuffer().insert([15, 0], "\n");
        });
        editor.getBuffer().insert([8, 0], "\n");

        assert.deepEqual(currentItems(), exactItems(messages));
      });

      it("invalidates cached anchors once at the poll after repeated row-changing edits", () => {
        const messages = [tracked(2), tracked(10), message("warning", 20, 20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        const projection = layer.cache.get("projection");
        const entries = projection[Symbol.iterator].bind(projection);
        const visitProjection = mock.fn(entries);
        projection[Symbol.iterator] = visitProjection;

        for (let index = 0; index < 20; index++) editor.getBuffer().insert([5, 0], "\n");

        assert.equal(visitProjection.mock.callCount(), 0);
        assert.deepEqual(currentItems(), exactItems(messages));
        assert.equal(visitProjection.mock.callCount(), 1);
      });

      it("keeps snapshot rows fixed when no inline marker tracks an edit", () => {
        const messages = [message("warning", 2, 2), message("warning", 20, 20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);

        editor.getBuffer().insert([5, 0], "\n");

        assert.deepEqual(currentItems(), exactItems(messages));
      });

      it("starts a new anchor when a provider repeats a moved diagnostic's old snapshot", () => {
        const original = tracked(10);
        layer.cache.set("data", [original]);
        provider.getItems(layer);
        editor.getBuffer().insert([5, 0], "\n");
        assert.equal(provider.getItems(layer)[0].row, 11);
        const replacement = tracked(10);
        layer.cache.set("data", [replacement]);

        assert.deepEqual(provider.getItems(layer), [{ row: 10, end: 10, cls: "warning" }]);
      });

      it("reprojects diagnostics covered by a fold and offsets the later ones", () => {
        const messages = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);

        const fold = editor.foldBufferRange([
          [4, 0],
          [12, 5],
        ]);
        assert.deepEqual(currentItems(), exactItems(messages));
        editor.unfoldBufferRow(4);
        assert.deepEqual(currentItems(), exactItems(messages));
        assert.notEqual(fold, undefined);
      });

      it("invalidates the full projection when the wrap column resets", () => {
        editor.getBuffer().setTextInRange(
          [
            [10, 0],
            [10, 11],
          ],
          "x".repeat(60),
        );
        editor.displayLayer.reset({ softWrapColumn: 40 });
        const messages = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);

        editor.displayLayer.reset({ softWrapColumn: 20 });

        assert.deepEqual(currentItems(), exactItems(messages));
      });

      it("coalesces pending same-row typing before a later overview update", () => {
        editor.setSoftWrapped(false);
        const messages = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");

        for (let i = 0; i < 80; i++) {
          editor.getBuffer().insert([10, 0], "x");
        }
        const result = provider.getItems(layer);

        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 2);
        assert.equal(result, null);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems(messages));
      });

      it("consumes layout changes after the diagnostics without normalizing unchanged rows", () => {
        const messages = [tracked(2), tracked(10)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        editor.getBuffer().insert([25, 0], "\n");

        assert.equal(provider.getItems(layer), null);
        assert.deepEqual(layer.cache.get("screenChanges"), []);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems(messages));

        editor.getBuffer().insert([5, 0], "\n");
        assert.deepEqual(provider.getItems(layer), exactItems(messages));
      });

      it("reprojects a reset even when it reproduces the same overview rows", () => {
        const messages = [tracked(2), tracked(10)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");
        editor.displayLayer.reset({ softWrapColumn: 80 });
        editor.screenPositionForBufferPosition.mock.resetCalls();

        assert.equal(provider.getItems(layer), null);
        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 4);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems(messages));
      });

      it("reprojects a full replacement with the same line count", () => {
        const messages = [tracked(2), tracked(10)];
        layer.cache.set("data", messages);
        provider.getItems(layer);
        mock.method(editor, "screenPositionForBufferPosition");

        editor.setText(editor.getText().replaceAll("lorem", "other"));
        const items = currentItems();

        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 4);
        assert.deepEqual(items, exactItems(messages));
      });

      it("refreshes a retired getter before later source edits", () => {
        const diagnostic = tracked(10);
        layer.cache.set("data", [diagnostic]);
        provider.getItems(layer);
        const retiredRange = diagnostic.location.displayRange;
        Object.defineProperty(diagnostic.location, "displayRange", {
          configurable: true,
          writable: true,
          value: retiredRange,
        });
        markerLayer.invalidateBuffer(editor.getBuffer());

        assert.equal(provider.getItems(layer), null);
        assert.equal(layer.cache.get("projection").get(diagnostic.key).tracksEdits, false);
        editor.getBuffer().insert([5, 0], "\n");
        assert.equal(provider.getItems(layer), null);
        assert.deepEqual(layer.cache.get("rendered").items, [{ row: 10, end: 10, cls: "warning" }]);
      });

      it("reprojects a rebound getter even when its descriptor still tracks edits", () => {
        const diagnostic = tracked(2);
        layer.cache.set("data", [diagnostic]);
        provider.getItems(layer);
        Object.defineProperty(diagnostic.location, "displayRange", {
          configurable: true,
          get: () => ({ start: { row: 10, column: 0 }, end: { row: 10, column: 5 } }),
        });

        markerLayer.invalidateBuffer(editor.getBuffer());

        assert.deepEqual(provider.getItems(layer), [{ row: 10, end: 10, cls: "warning" }]);
        assert.equal(layer.update.mock.callCount(), 1);
      });

      it("reprojects a retired getter selectively while reusing unrelated anchors", () => {
        const diagnostics = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", diagnostics);
        provider.getItems(layer);
        const retired = diagnostics[1];
        Object.defineProperty(retired.location, "displayRange", {
          configurable: true,
          writable: true,
          value: retired.location.displayRange,
        });
        mock.method(editor, "screenPositionForBufferPosition");

        markerLayer.invalidateBuffer(editor.getBuffer(), { resetProjection: false });

        assert.equal(provider.getItems(layer), null);
        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 2);
        assert.equal(layer.cache.get("projection").get(retired.key).tracksEdits, false);
        assert.deepEqual(layer.cache.get("rendered").items, exactItems(diagnostics));
      });

      it("keeps pending layout shifts while selectively retiring an anchor", () => {
        const diagnostics = [tracked(2), tracked(10), tracked(20)];
        layer.cache.set("data", diagnostics);
        provider.getItems(layer);
        editor.getBuffer().insert([5, 0], "\n");
        const retired = diagnostics[1];
        Object.defineProperty(retired.location, "displayRange", {
          configurable: true,
          writable: true,
          value: retired.location.displayRange,
        });
        mock.method(editor, "screenPositionForBufferPosition");

        markerLayer.invalidateBuffer(editor.getBuffer(), { resetProjection: false });
        const items = provider.getItems(layer);

        assert.equal(editor.screenPositionForBufferPosition.mock.callCount(), 2);
        assert.deepEqual(items, exactItems(diagnostics));
        assert.deepEqual(
          items.map((item) => item.row),
          [2, 11, 21],
        );
      });

      it("invalidates only editors of the changed buffer", () => {
        const other = lumine.workspace.buildTextEditor();
        const otherLayer = createLayer(other, provider);
        markerLayer.invalidateBuffer(editor.getBuffer());

        assert.equal(layer.update.mock.callCount(), 1);
        assert.equal(otherLayer.update.mock.callCount(), 0);
        otherLayer.disposables.dispose();
        other.destroy();
      });

      it("preserves a change of keys even when their geometry is identical", () => {
        const original = tracked(2, "old-key");
        layer.cache.set("data", [original]);
        provider.getItems(layer);
        const replacement = tracked(2, "new-key");
        layer.cache.set("data", [replacement]);

        assert.deepEqual(provider.getItems(layer), [{ row: 2, end: 2, cls: "warning" }]);
        assert.equal(layer.cache.get("projection").has(original.key), false);
        assert.equal(layer.cache.get("projection").get(replacement.key).message, replacement);
      });

      it("preserves raw membership changes hidden by the hub's range merging", () => {
        const first = tracked(2, "first");
        const second = tracked(2, "second");
        layer.cache.set("data", [first, second]);
        provider.getItems(layer);
        layer.items = [{ row: 2, end: 2, cls: "warning" }];
        layer.cache.set("data", [first]);

        assert.deepEqual(provider.getItems(layer), [{ row: 2, end: 2, cls: "warning" }]);
      });

      it("does not hide a severity change at unchanged rows", () => {
        const diagnostic = tracked(2);
        layer.cache.set("data", [diagnostic]);
        provider.getItems(layer);
        const replacement = message("error", 2, 2);
        replacement.key = diagnostic.key;
        layer.cache.set("data", [replacement]);

        assert.deepEqual(provider.getItems(layer), [{ row: 2, end: 2, cls: "error" }]);
      });

      it("revisits hidden hints when the setting changes", () => {
        const diagnostic = message("hint", 2, 2);
        layer.cache.set("data", [diagnostic]);
        assert.deepEqual(provider.getItems(layer), []);
        assert.equal(provider.getItems(layer), null);

        lumine.config.set("linter.marker.showHints", true);

        assert.deepEqual(provider.getItems(layer), [{ row: 2, end: 2, cls: "hint" }]);
        lumine.config.set("linter.marker.showHints", false);
        assert.deepEqual(provider.getItems(layer), []);
      });
    });
  });
});
