const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const specDirectory = require("node:path").resolve(__dirname, "../../spec");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { CompositeDisposable, Disposable, Emitter } = require("lumine");

describe("diagnostic projection startup", () => {
  it("loads projection only for an editor or diagnostic operation", () => {
    const isolatedModule = { exports: {} };
    let runtimeLoads = 0;
    let receiver;
    vm.runInNewContext(fs.readFileSync(path.join(specDirectory, "../lib/bootstrap.js"), "utf8"), {
      module: isolatedModule,
      require(request) {
        if (request === "lumine") return { CompositeDisposable, Emitter };
        if (request === "./message-metadata") return require("../../lib/message-metadata");
        if (request === "./linter-ui-runtime") {
          runtimeLoads++;
          return {
            patchEditor() {
              receiver = this;
              return "patched";
            },
            getMarkerMessages(messages) {
              receiver = this;
              return messages;
            },
          };
        }
        throw new Error(`Unexpected projection bootstrap dependency: ${request}`);
      },
      lumine: {
        workspace: {
          observeTextEditors: () => new Disposable(),
          getCenter: () => ({ observeActivePaneItem: () => new Disposable() }),
        },
        config: {
          observe(_key, callback) {
            callback(undefined);
            return new Disposable();
          },
        },
      },
      window: { cancelIdleCallback() {} },
    });
    const ui = new isolatedModule.exports.LinterUI();
    assert.equal(runtimeLoads, 0);
    assert.equal(ui.patchEditor({}), "patched");
    assert.equal(runtimeLoads, 1);
    const messages = [{}];
    assert.equal(ui.getMarkerMessages(messages), messages);
    assert.equal(runtimeLoads, 1);
    assert.equal(receiver, ui);
    ui.dispose();
  });
});
