const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const LinterUI = require("../../lib/linter-ui");
const path = require("node:path");
const { normalizeMessages } = require("../../lib/helpers");
const {
  createContextHelpProvider,
  messagesAtPosition,
} = require("../../lib/context-help-provider");

// Tooltips and panels share the answer; each surface renders its own element.
describe("lib/context-help-provider", () => {
  let ui;
  let editor;
  let buffer;
  let provider;

  beforeEach(async () => {
    const textGrammarPackage = await lumine.packages.activatePackage("language-text");
    await textGrammarPackage.resourceLoadPromise;
    editor = lumine.workspace.buildTextEditor();
    editor.setText("const unused = 1;\nlegacy();\n");
    buffer = editor.getBuffer();
    ui = new LinterUI();
    ui.patchEditor(editor);
    ui.setActiveItem(editor);
    provider = createContextHelpProvider();
    lumine.config.set("linter.showContextHelp", true);
  });

  afterEach(() => {
    ui?.dispose();
    ui = null;
  });

  const message = (overrides = {}) => ({
    severity: "warning",
    excerpt: "unused variable",
    linterName: "spec-linter",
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

  const publish = (messages) => {
    normalizeMessages("spec", messages);
    ui.render({ added: messages, removed: [], messages });
  };

  describe("getHelp", () => {
    it("defers custom content until rendering and creates a fresh element for each surface", () => {
      const description = mock.fn(async () => "no-unused-vars");
      publish([message({ description })]);

      const answer = provider.getHelp(editor, { row: 0, column: 8 });
      assert.equal(description.mock.callCount(), 0);
      assert.equal(answer.contents.element, undefined);

      const tooltip = answer.contents.render();
      const panel = answer.contents.render();
      assert.notEqual(tooltip, panel);
      assert.notEqual(
        tooltip.querySelector(".linter-hover-item"),
        panel.querySelector(".linter-hover-item"),
      );
      assert.equal(tooltip.textContent, panel.textContent);
      assert.notEqual(description.mock.callCount(), 0);
    });

    it("declines cancelled requests for text and gutter help", () => {
      publish([message()]);
      const controller = new AbortController();
      controller.abort();

      assert.equal(
        provider.getHelp(editor, { row: 0, column: 8 }, { signal: controller.signal }),
        null,
      );
      assert.equal(provider.getGutterHelp(editor, 0, { signal: controller.signal }), null);
    });

    it("answers with the messages covering the position, most severe first", () => {
      publish([
        message(),
        message({
          severity: "error",
          excerpt: "assigned but never read",
          linterName: "other-linter",
        }),
      ]);

      const answer = provider.getHelp(editor, { row: 0, column: 8 });
      const items = answer.contents.render().querySelectorAll(".linter-hover-item");
      assert.equal(items.length, 2);
      assert.ok(items[0].classList.contains("error"));
      assert.ok(
        items[0]
          .querySelector(".linter-hover-excerpt")
          .textContent.includes("assigned but never read"),
      );
      assert.ok(items[1].classList.contains("warning"));
      assert.equal(items[1].querySelector(".linter-hover-source").textContent, "spec-linter");
      // The narrowest span they agree on is what the tooltip watches to know
      // the pointer has left the thing being described.
      assert.equal(
        answer.range.isEqual([
          [0, 6],
          [0, 12],
        ]),
        true,
      );
    });

    it("declines where there is nothing to report", () => {
      publish([message()]);
      assert.equal(provider.getHelp(editor, { row: 0, column: 0 }), null);
      assert.equal(provider.getHelp(editor, { row: 1, column: 2 }), null);
    });

    it("follows a diagnostic shifted by an edit before it", () => {
      publish([message()]);

      editor.setTextInBufferRange(
        [
          [0, 0],
          [0, 0],
        ],
        "prefix\n",
      );

      assert.equal(provider.getHelp(editor, { row: 0, column: 8 }), null);
      assert.notEqual(provider.getHelp(editor, { row: 1, column: 8 }), null);
    });

    it("finds later diagnostics after earlier lines are deleted", () => {
      editor.setText(Array(40).fill("const unused = 1;").join("\n"));
      const messages = [20, 30].map((row) =>
        message({
          excerpt: `row ${row}`,
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [row, 6],
              [row, 12],
            ],
          },
        }),
      );
      normalizeMessages("spec", messages, { markerInvalidation: "never" });
      ui.render({ added: messages, removed: [], messages });

      buffer.deleteRows(0, 14);

      const answer = provider.getHelp(editor, { row: 15, column: 8 });
      assert.notEqual(answer, null);
      assert.equal(
        answer.contents.render().querySelector(".linter-hover-excerpt").textContent.trim(),
        "row 30",
      );
    });

    it("reads only nearby diagnostic ranges when hovering near the end of a file", () => {
      editor.setText(Array(200).fill("const unused = 1;").join("\n"));
      const messages = Array.from({ length: 200 }, (_, row) =>
        message({
          excerpt: `row ${row}`,
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [row, 6],
              [row, 12],
            ],
          },
        }),
      );
      publish(messages);
      const reads = messages.map((entry) => mock.getter(entry.location, "displayRange"));

      const answer = provider.getHelp(editor, { row: 199, column: 8 });

      assert.equal(answer.contents.render().querySelectorAll(".linter-hover-item").length, 1);
      assert.equal(
        reads.slice(0, -1).every((read) => read.mock.callCount() === 0),
        true,
      );
    });

    it("shows a tagged diagnostic once despite its additional decoration markers", () => {
      publish([message({ tags: ["unnecessary", "deprecated"] })]);

      const answer = provider.getHelp(editor, { row: 0, column: 8 });

      assert.equal(answer.contents.render().querySelectorAll(".linter-hover-item").length, 1);
    });

    it("returns fresh metadata when its standing diagnostic key is unchanged", () => {
      const original = message();
      publish([original]);
      const replacement = message({
        solutions: [
          {
            title: "Use the value",
            position: [
              [0, 6],
              [0, 12],
            ],
            replaceWith: "used",
          },
        ],
      });
      normalizeMessages("spec", [replacement]);
      assert.equal(replacement.key, original.key);

      ui.render({ added: [], removed: [], updated: [replacement], messages: [replacement] });

      assert.equal(messagesAtPosition(buffer, { row: 0, column: 8 })[0], replacement);
    });

    it("declines while the setting is off", () => {
      publish([message()]);
      lumine.config.set("linter.showContextHelp", false);
      assert.equal(provider.getHelp(editor, { row: 0, column: 8 }), null);
      assert.equal(provider.getGutterHelp(editor, 0), null);
    });

    it("says where a message came from, and what it is called there", () => {
      publish([message({ linterName: "ruff language server", description: "Ruff: F401" })]);

      const answer = provider.getHelp(editor, { row: 0, column: 8 });
      const meta = answer.contents.render().querySelector(".linter-hover-meta");
      assert.equal(meta.querySelector(".linter-hover-source").textContent, "ruff language server");
      // The long form opens with the name of the tool that produced it, which
      // the line has already said.
      assert.equal(meta.querySelector(".linter-hover-detail").textContent, "F401");
    });

    it("leaves a long form alone when it is not repeating the source", () => {
      publish([message({ linterName: "pyflakes", description: "see PEP 8: line too long" })]);

      const answer = provider.getHelp(editor, { row: 0, column: 8 });
      assert.equal(
        answer.contents.render().querySelector(".linter-hover-detail").textContent,
        "see PEP 8: line too long",
      );
    });

    it("fills a long form that only resolves when it is asked for", async () => {
      const description = mock.fn(async () => "no-unused-vars");
      publish([message({ description })]);

      const answer = provider.getHelp(editor, { row: 0, column: 8 });
      const element = answer.contents.render();
      const detail = element.querySelector(".linter-hover-detail");
      assert.equal(detail.textContent, "");

      // Only an element still in the document is written to: a tooltip
      // dismissed while the provider was thinking has taken its own away.
      globalThis.attachToDOM(element);
      await description.mock.calls.at(-1).result;
      await Promise.resolve();
      assert.equal(detail.textContent, "no-unused-vars");
    });

    it("shows one structured rule code and provider while related paths have their own navigation", () => {
      const file = path.resolve("project", "[c] main ą😀.dat");
      const description = `sofistik-linter: G310\n\n${file}:150:3: Original SOFILOAD program header.`;
      publish([
        message({
          linterName: "SOFiSTiK Language Server",
          source: "sofistik-linter",
          code: "G310",
          description,
          location: { ...message().location, file },
          relatedInformation: [
            {
              message: "Original SOFILOAD program header.",
              location: {
                file,
                position: [
                  [149, 2],
                  [149, 10],
                ],
              },
            },
          ],
        }),
      ]);
      const element = provider.getHelp(editor, { row: 0, column: 8 }).contents.render();
      assert.equal(element.querySelector(".linter-hover-code").textContent, "G310");
      assert.equal(
        element.querySelector(".linter-hover-source").textContent,
        "SOFiSTiK Language Server",
      );
      assert.equal(element.querySelector(".linter-hover-detail").textContent, "");
      assert.equal(element.textContent.match(/G310/g).length, 1);
      assert.ok(!element.textContent.includes("file://"));
      assert.ok(!element.textContent.includes("%20"));
      const link = element.querySelector(".linter-hover-related-location");
      assert.equal(link.tagName, "BUTTON");
      assert.equal(link.textContent, "[c] main ą😀.dat:150:3");
      assert.equal(link.title, `${file}:150:3`);
      mock.method(lumine.workspace, "open", async () => editor);
      link.click();
      assert.deepEqual(
        lumine.workspace.open.mock.calls.map((call) => call.arguments),
        [
          [
            file,
            {
              initialLine: 149,
              initialColumn: 2,
              pending: true,
            },
          ],
        ],
      );
    });

    it("recognizes a related location in the same file when only the buffer names it", () => {
      const file = path.resolve("project", "src", "main.dat");
      mock.method(buffer, "getPath", () => file);
      const relativizePathResult = ["project", "src/main.dat"];
      mock.method(lumine.project, "relativizePath", () => relativizePathResult);
      const diagnostic = message();
      delete diagnostic.location.file;
      diagnostic.relatedInformation = [
        { message: "Defined here.", location: { file, position: diagnostic.location.position } },
      ];
      publish([diagnostic]);

      const element = provider.getHelp(editor, { row: 0, column: 8 }).contents.render();
      assert.equal(
        element.querySelector(".linter-hover-related-location").textContent,
        "main.dat:1:7",
      );
    });

    it("uses project-relative paths for another file without conflating matching basenames", () => {
      const file = path.resolve("project", "src", "main.dat");
      const child = path.resolve("project", "includes", "main.dat");
      mock.method(lumine.project, "relativizePath", (target) => [
        path.resolve("project"),
        path.relative(path.resolve("project"), target),
      ]);
      publish([
        message({
          code: 0,
          location: { ...message().location, file },
          relatedInformation: [
            {
              message: "Value defined here.",
              location: {
                file: child,
                position: [
                  [4, 0],
                  [4, 5],
                ],
              },
            },
          ],
        }),
      ]);
      const element = provider.getHelp(editor, { row: 0, column: 8 }).contents.render();
      assert.equal(element.querySelector(".linter-hover-code").textContent, "0");
      assert.equal(
        element.querySelector(".linter-hover-related-location").textContent,
        `${path.join("includes", "main.dat")}:5:1`,
      );
    });

    it("keeps unsupported targets inert and renders related messages as text", () => {
      publish([
        message({
          code: "G310",
          relatedInformation: [
            { message: "<img src=x onerror=alert(1)>", uri: "javascript:alert(1)" },
          ],
        }),
      ]);
      const element = provider.getHelp(editor, { row: 0, column: 8 }).contents.render();
      assert.equal(
        element.querySelector(".linter-hover-related-message").textContent,
        "<img src=x onerror=alert(1)>",
      );
      assert.equal(element.querySelector("img"), null);
      assert.equal(element.querySelector(".linter-hover-related-location"), null);
      assert.equal(
        element.querySelector(".linter-hover-related-uri").textContent,
        "javascript:alert(1)",
      );
    });

    it("preserves additional provider prose when structured metadata is present", () => {
      publish([
        message({
          code: "F401",
          source: "Ruff",
          description: "This declaration has no references.",
        }),
      ]);
      const element = provider.getHelp(editor, { row: 0, column: 8 }).contents.render();
      assert.equal(
        element.querySelector(".linter-hover-detail").textContent,
        "This declaration has no references.",
      );
    });
  });

  describe("getGutterHelp", () => {
    it("collects everything on the row, whatever column it starts at", () => {
      publish([
        message(),
        message({
          severity: "error",
          excerpt: "later on the same line",
          location: {
            file: "/spec.js",
            buffer,
            position: [
              [0, 15],
              [0, 17],
            ],
          },
        }),
      ]);

      const answer = provider.getGutterHelp(editor, 0);
      assert.equal(answer.contents.render().querySelectorAll(".linter-hover-item").length, 2);
      // No range: the answer is about the row, and the tooltip stands for all
      // of it rather than for the columns the messages happen to cover.
      assert.equal(answer.range, undefined);

      assert.equal(provider.getGutterHelp(editor, 1), null);
    });
  });
});
