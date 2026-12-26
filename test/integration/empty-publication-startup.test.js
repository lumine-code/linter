const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { Emitter, CompositeDisposable } = require("lumine");

describe("empty indie diagnostic publications", () => {
  it("preserves clearing events without loading message processing", () => {
    const isolatedModule = { exports: {} };
    let validations = 0;
    let normalizations = 0;
    vm.runInNewContext(
      fs.readFileSync(path.join(specDirectory, "../lib/indie-delegate.js"), "utf8"),
      {
        module: isolatedModule,
        lumine: { window: { isDevMode: () => true } },
        require(request) {
          if (request === "lumine") return { Emitter, CompositeDisposable };
          if (request === "node:util") return require("node:util");
          if (request === "node:timers") return require("node:timers");
          if (request === "./message-metadata") return require("../../lib/message-metadata");
          if (request === "./validate")
            return {
              messages: () => {
                validations++;
                return false;
              },
            };
          if (request === "./helpers")
            return {
              normalizeMessages: () => {
                normalizations++;
              },
            };
          throw new Error(`Unexpected publication dependency: ${request}`);
        },
      },
    );
    const delegate = new isolatedModule.exports({ name: "Startup" }, 1);
    const events = [];
    delegate.onDidUpdate((event) => events.push(event));
    const options = { showProjectView: true };
    delegate.setMessages("C:/startup/test.js", []);
    assert.equal(events[0].length, 0);
    assert.deepEqual(structuredClone(events[0].affectedFiles), [
      require("../../lib/message-metadata").normalizePath("C:/startup/test.js"),
    ]);
    assert.equal(delegate.messages.size, 1);
    assert.deepEqual(structuredClone(delegate.getMessages()), []);
    delegate.setAllMessages([], options);
    assert.deepEqual(structuredClone(events[1].messages), []);
    assert.equal(events[1].options, options);
    assert.equal(delegate.messages.size, 0);
    assert.equal(validations, 0);
    assert.equal(normalizations, 0);
    delegate.setAllMessages(new Proxy([], {}));
    assert.equal(validations, 1);
    assert.equal(events.length, 2);
    delegate.dispose();
    delegate.setMessages("C:/startup/test.js", []);
    assert.equal(events.length, 2);
  });
});
