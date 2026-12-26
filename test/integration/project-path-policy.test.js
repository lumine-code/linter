const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const path = require("node:path");
const { Disposable } = require("lumine");

describe("linter.registry project path policy", () => {
  let subscription;
  let delegate;
  const projectPath = path.join(path.parse(specDirectory).root, "project-path-policy-spec");
  const ignoredPath = path.join(projectPath, "vendor", "bundle.min.js");

  beforeEach(async () => {
    await lumine.packages.activatePackage("linter");
    subscription = lumine.packages.serviceHub.consume("linter.registry", "^1.0.0", (register) => {
      const current = register({ name: "Project path policy spec" });
      delegate = current;
      return new Disposable(() => current.dispose());
    });
  });

  afterEach(async () => {
    subscription?.dispose();
    await lumine.packages.deactivatePackage("linter");
    lumine.config.unset("linter.ignoreGlob");
  });

  it("uses the default minified file glob and requires an explicit dot component", () => {
    lumine.config.unset("linter.ignoreGlob");
    assert.equal(delegate.isPathIgnored(ignoredPath), true);
    assert.equal(delegate.isPathIgnored(path.join(projectPath, "bundle.min.css")), true);
    assert.equal(delegate.isPathIgnored(path.join(projectPath, "bundle.js")), false);
    assert.equal(delegate.isPathIgnored(path.join(projectPath, ".cache", "bundle.min.js")), false);
    assert.equal(delegate.isPathIgnored(path.join(projectPath, ".bundle.min.js")), false);

    lumine.config.set("linter.ignoreGlob", "**/{.cache,.bundle.min.js}");
    assert.equal(delegate.isPathIgnored(path.join(projectPath, ".cache")), true);
    assert.equal(delegate.isPathIgnored(path.join(projectPath, ".bundle.min.js")), true);
    assert.equal(delegate.isPathIgnored(ignoredPath), false);

    lumine.config.set("linter.ignoreGlob", "**/.cache/*.min.js");
    assert.equal(delegate.isPathIgnored(path.join(projectPath, ".cache", "bundle.min.js")), true);
  });

  it("matches whole paths using native separators and preserves POSIX backslashes", () => {
    const glob = `${projectPath.split(path.sep).join("/")}/vendor/*.min.js`;
    lumine.config.set("linter.ignoreGlob", glob);
    assert.equal(delegate.isPathIgnored(ignoredPath), true);
    assert.equal(
      delegate.isPathIgnored(path.join(projectPath, "src", "vendor", "bundle.min.js")),
      false,
    );

    const backslashPath = path.join(projectPath, "vendor\\bundle.min.js");
    assert.equal(delegate.isPathIgnored(backslashPath), process.platform === "win32");

    if (process.platform !== "win32") {
      lumine.config.set("linter.ignoreGlob", String.raw`${projectPath}/vendor\\bundle.min.js`);
      assert.equal(delegate.isPathIgnored(backslashPath), true);
    }
  });

  it("reads the current setting and returns false for a missing path or empty glob", () => {
    lumine.config.set("linter.ignoreGlob", "**/vendor/*.min.js");
    assert.equal(delegate.isPathIgnored(ignoredPath), true);
    assert.equal(delegate.isPathIgnored(null), false);
    assert.equal(delegate.isPathIgnored(""), false);

    lumine.config.set("linter.ignoreGlob", "");
    assert.equal(delegate.isPathIgnored(ignoredPath), false);

    lumine.config.set("linter.ignoreGlob", "**/vendor");
    assert.equal(delegate.isPathIgnored(path.join(projectPath, "vendor")), true);
    assert.equal(delegate.isPathIgnored(ignoredPath), false);
  });

  it("retires an old delegate when the provider is replaced", async () => {
    lumine.config.set("linter.ignoreGlob", "**/vendor/*.min.js");
    const previous = delegate;
    assert.equal(previous.isPathIgnored(ignoredPath), true);

    await lumine.packages.deactivatePackage("linter");
    assert.equal(previous.isPathIgnored(ignoredPath), false);

    await lumine.packages.activatePackage("linter");
    assert.notEqual(delegate, previous);
    assert.equal(delegate.isPathIgnored(ignoredPath), true);
    assert.equal(previous.isPathIgnored(ignoredPath), false);
  });
});
