const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("fs");
const path = require("path");

const root = path.join(specDirectory, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const exists = (rel) => fs.existsSync(path.join(root, rel));
// The keymap/menu files are JSONC (JSON with comments and trailing commas).
// Strip whole-line comments and trailing commas before JSON.parse so the tests
// can validate their structure without pulling in a JSONC parser.
const parseJsonc = (rel) =>
  JSON.parse(
    read(rel)
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/,(\s*[}\]])/g, "$1"),
  );

// Guards for the CSON -> JSON / Less -> CSS modernization, and for the boundary
// the front end was extracted across: what the hub ships is the markers, the
// hover and the services, and nothing that draws a panel.
describe("linter package assets", () => {
  it("ships keymaps and menus as JSONC, not CSON or plain JSON", () => {
    assert.equal(exists("keymaps/main.jsonc"), true);
    assert.equal(exists("menus/main.jsonc"), true);
    assert.equal(exists("keymaps/linter-bundle.cson"), false);
    assert.equal(exists("menus/linter-bundle.cson"), false);
    assert.equal(exists("keymaps/main.json"), false);
    assert.equal(exists("menus/main.json"), false);
  });

  it("uses the linter: command prefix in the keymap and menu", () => {
    const keymap = parseJsonc("keymaps/main.jsonc");
    assert.equal(keymap["lumine-text-editor:not([mini])"]["alt-'"], "linter:next");

    const menu = parseJsonc("menus/main.jsonc");
    const flat = JSON.stringify(menu);
    assert.ok(flat.includes("linter:lint"));
    // Menu entries must use the singular `command` key.
    assert.ok(!flat.includes('"commands"'));
  });

  // The front end is `diagnostics`'s. Its commands, its reveal-tier key and
  // its root class must not be named from here.
  it("names nothing that belongs to the panel", () => {
    for (const file of ["keymaps/main.jsonc", "menus/main.jsonc"]) {
      const source = read(file);
      assert.ok(!source.includes('"diagnostics:'));
      assert.ok(!source.includes("alt-l"));
      assert.ok(!source.includes("toggle-panel"));
    }
  });

  it("ships a CSS stylesheet built on custom properties, not Less", () => {
    assert.equal(exists("styles/linter.css"), true);
    assert.equal(exists("styles/linter-bundle.less"), false);
    const css = read("styles/linter.css");
    assert.ok(css.includes("var(--"));
    // Check the code, not the explanatory header comment, for Less leftovers.
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    assert.ok(!cssWithoutComments.includes('@import "ui-variables"'));
    assert.doesNotMatch(cssWithoutComments, /\bfade\(|\bcontrast\(|\blighten\(|\bdarken\(/);
  });

  it("keeps every diagnostic underline one pixel thick", () => {
    const css = read("styles/linter.css");
    assert.match(css, /\.linter-text\s*\{[^}]*text-decoration-thickness:\s*1px;/);
  });

  it("styles the decorations and the hover, and nothing the panel draws", () => {
    const css = read("styles/linter.css");
    assert.ok(css.includes(".linter-hover"));
    assert.ok(!css.includes(".diagnostics"));
    assert.ok(!css.includes(".diagnostics-status"));
    assert.ok(!css.includes(".diagnostics-row"));
  });

  it("is named `linter`, scopes its dependencies, and drops lodash", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, "linter");
    assert.equal(pkg.author, "lumine-code");
    assert.equal(pkg.repository, "https://github.com/lumine-code/linter");
    assert.equal(pkg.dependencies.lodash, undefined);
    // The view libraries went with the view: the hub renders no DOM of its own.
    assert.equal(pkg.dependencies["@lumine-code/etch"], undefined);
    assert.equal(pkg.dependencies.etch, undefined);
  });

  it("leaves the status bar and the panel's settings to the front end", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.consumedServices["status-bar"], undefined);
    assert.equal(pkg.configSchema.defaultSortMethod, undefined);
    assert.equal(pkg.configSchema.statusMode, undefined);
    // A hub has nothing to teach; the tips went with the surfaces.
    assert.equal(pkg.backgroundTips, undefined);
  });

  it("keeps the shared linter service contract intact", () => {
    const pkg = JSON.parse(read("package.json"));
    assert.equal(
      pkg.providedServices["linter.registry"].versions["1.0.0"],
      "provideLinterRegistry",
    );
    assert.equal(pkg.providedServices["linter.editors"].versions["1.0.0"], "provideLinterEditors");
    assert.equal(
      pkg.providedServices["intentions.list"].versions["1.0.0"],
      "provideIntentionsList",
    );
    assert.equal(pkg.providedServices["mcp.tools"].versions["1.0.0"], "provideMcpTools");
    assert.equal(pkg.providedServices["marker.layer"].versions["1.0.0"], "provideMarkerLayer");
    assert.equal(pkg.consumedServices["linter.provider"].versions["^1.0.0"], "consumeLinter");
    assert.equal(pkg.consumedServices["linter.ui"].versions["^1.0.0"], "consumeLinterUI");
    assert.equal(pkg.consumedServices["linter.adapter"].versions["^1.0.0"], "consumeLinterAdapter");
  });

  it("has no leftover linter-bundle / lodash / unscoped-fork references in lib", () => {
    const libDir = path.join(root, "lib");
    for (const file of fs.readdirSync(libDir)) {
      if (!/\.js$/.test(file)) continue;
      const src = fs.readFileSync(path.join(libDir, file), "utf8");
      // util.js documents what it replaces, so allow the word "lodash" there.
      const scrubbed = file === "util.js" ? src.replace(/lodash/g, "") : src;
      assert.ok(!scrubbed.includes("linter-bundle"));
      assert.ok(!scrubbed.includes("lodash"));
      assert.ok(!scrubbed.includes("@asiloisad/select-list"));
    }
  });
});
