const path = require("node:path");
const { Disposable } = require("lumine");

describe("linter.registry project path policy", () => {
  let subscription;
  let delegate;
  const projectPath = path.join(path.parse(__dirname).root, "project-path-policy-spec");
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
    expect(delegate.isPathIgnored(ignoredPath)).toBe(true);
    expect(delegate.isPathIgnored(path.join(projectPath, "bundle.min.css"))).toBe(true);
    expect(delegate.isPathIgnored(path.join(projectPath, "bundle.js"))).toBe(false);
    expect(delegate.isPathIgnored(path.join(projectPath, ".cache", "bundle.min.js"))).toBe(false);
    expect(delegate.isPathIgnored(path.join(projectPath, ".bundle.min.js"))).toBe(false);

    lumine.config.set("linter.ignoreGlob", "**/{.cache,.bundle.min.js}");
    expect(delegate.isPathIgnored(path.join(projectPath, ".cache"))).toBe(true);
    expect(delegate.isPathIgnored(path.join(projectPath, ".bundle.min.js"))).toBe(true);
    expect(delegate.isPathIgnored(ignoredPath)).toBe(false);

    lumine.config.set("linter.ignoreGlob", "**/.cache/*.min.js");
    expect(delegate.isPathIgnored(path.join(projectPath, ".cache", "bundle.min.js"))).toBe(true);
  });

  it("matches whole paths using native separators and preserves POSIX backslashes", () => {
    const glob = `${projectPath.split(path.sep).join("/")}/vendor/*.min.js`;
    lumine.config.set("linter.ignoreGlob", glob);
    expect(delegate.isPathIgnored(ignoredPath)).toBe(true);
    expect(delegate.isPathIgnored(path.join(projectPath, "src", "vendor", "bundle.min.js"))).toBe(
      false,
    );

    const backslashPath = path.join(projectPath, "vendor\\bundle.min.js");
    expect(delegate.isPathIgnored(backslashPath)).toBe(process.platform === "win32");

    if (process.platform !== "win32") {
      lumine.config.set("linter.ignoreGlob", String.raw`${projectPath}/vendor\\bundle.min.js`);
      expect(delegate.isPathIgnored(backslashPath)).toBe(true);
    }
  });

  it("reads the current setting and returns false for a missing path or empty glob", () => {
    lumine.config.set("linter.ignoreGlob", "**/vendor/*.min.js");
    expect(delegate.isPathIgnored(ignoredPath)).toBe(true);
    expect(delegate.isPathIgnored(null)).toBe(false);
    expect(delegate.isPathIgnored("")).toBe(false);

    lumine.config.set("linter.ignoreGlob", "");
    expect(delegate.isPathIgnored(ignoredPath)).toBe(false);

    lumine.config.set("linter.ignoreGlob", "**/vendor");
    expect(delegate.isPathIgnored(path.join(projectPath, "vendor"))).toBe(true);
    expect(delegate.isPathIgnored(ignoredPath)).toBe(false);
  });

  it("retires an old delegate when the provider is replaced", async () => {
    lumine.config.set("linter.ignoreGlob", "**/vendor/*.min.js");
    const previous = delegate;
    expect(previous.isPathIgnored(ignoredPath)).toBe(true);

    await lumine.packages.deactivatePackage("linter");
    expect(previous.isPathIgnored(ignoredPath)).toBe(false);

    await lumine.packages.activatePackage("linter");
    expect(delegate).not.toBe(previous);
    expect(delegate.isPathIgnored(ignoredPath)).toBe(true);
    expect(previous.isPathIgnored(ignoredPath)).toBe(false);
  });
});
