const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const MessageRegistry = require("../../lib/message-registry");

describe("lib/message-registry", () => {
  let registry;
  let updates;
  const linter = { name: "spec" };
  const message = (excerpt) => ({ key: excerpt, excerpt });

  beforeEach(() => {
    registry = new MessageRegistry();
    updates = [];
    registry.onDidUpdateMessages((update) => updates.push(update));
  });

  afterEach(() => registry.dispose());

  it("commits every snapshot synchronously", () => {
    registry.set({ messages: [message("one")], linter, buffer: null });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].added[0].excerpt, "one");
  });

  it("commits deletions synchronously", () => {
    registry.set({ messages: [message("one")], linter, buffer: null });
    registry.deleteByLinter(linter);

    assert.equal(updates.length, 2);
    assert.equal(updates[1].removed[0].excerpt, "one");
    assert.deepEqual(registry.messages, []);
  });

  it("keeps same-name providers independent when publishing and removing snapshots", () => {
    const first = { name: "shared" };
    const second = { name: "shared" };
    const one = message("one");
    const two = message("two");
    registry.set({ messages: [one], linter: first, buffer: null });
    registry.set({ messages: [two], linter: second, buffer: null });

    assert.deepEqual(registry.messages, [one, two]);
    registry.deleteByLinter(first);

    assert.deepEqual(registry.messages, [two]);
    assert.deepEqual(updates[2].removed, [one]);
    const replacement = message("replacement");
    registry.set({ messages: [replacement], linter: first, buffer: null });
    assert.deepEqual(registry.messages, [two, replacement]);
  });

  it("deletes a batch of messages in one update", () => {
    const one = message("one");
    const two = message("two");
    const three = message("three");
    registry.set({ messages: [one, two, three], linter, buffer: null });

    assert.equal(registry.deleteMessages([one, three]), true);

    assert.equal(updates.length, 2);
    assert.deepEqual(updates[1].removed, [one, three]);
    assert.deepEqual(updates[1].added, []);
    assert.deepEqual(registry.messages, [two]);
  });

  it("reports nothing to delete when none of the messages are known", () => {
    registry.set({ messages: [message("one")], linter, buffer: null });

    assert.equal(registry.deleteMessages([message("other")]), false);
    assert.equal(registry.deleteMessages([]), false);
    assert.equal(updates.length, 1);
  });

  it("does not resurrect a deleted message on the next snapshot", () => {
    const one = message("one");
    const two = message("two");
    registry.set({ messages: [one, two], linter, buffer: null });
    registry.deleteMessages([one]);

    // The provider republishes what it still believes: the deleted message is
    // an addition again, which is the same answer a fresh lint would give.
    registry.set({ messages: [one, two], linter, buffer: null });

    assert.deepEqual(updates[2].added, [one]);
    assert.deepEqual(registry.messages.map((m) => m.excerpt).sort(), ["one", "two"]);
  });

  it("processes a snapshot published reentrantly by an update listener", () => {
    let reentered = false;
    registry.onDidUpdateMessages(() => {
      if (reentered) return;
      reentered = true;
      registry.set({ messages: [message("two")], linter, buffer: null });
    });

    registry.set({ messages: [message("one")], linter, buffer: null });

    assert.equal(updates.length, 2);
    assert.equal(updates[1].added[0].excerpt, "two");
    assert.equal(updates[1].removed[0].excerpt, "one");
  });

  it("retains one canonical object for an equivalent same-key snapshot", () => {
    const first = message("same");
    const replacement = message("same");
    registry.set({ messages: [first], linter, buffer: null });
    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(updates.length, 1);
    assert.equal(registry.messages[0], first);
    assert.equal(registry.messagesMap.values().next().value.oldMessages[0], first);
    assert.equal(registry.deleteMessages([first]), true);
    assert.deepEqual(registry.messages, []);
  });

  it("publishes updated quick fixes without removing the diagnostic", () => {
    const first = { ...message("same"), solutions: [{ title: "old", replaceWith: "old" }] };
    const replacement = { ...message("same"), solutions: [{ title: "new", replaceWith: "new" }] };
    registry.set({ messages: [first], linter, buffer: null });
    registry.set({ messages: [replacement], linter, buffer: null });

    assert.deepEqual(updates[1].added, []);
    assert.deepEqual(updates[1].removed, []);
    assert.deepEqual(updates[1].updated, [replacement]);
    assert.equal(registry.messages[0], replacement);
    assert.equal(registry.messagesMap.values().next().value.oldMessages[0], replacement);
    assert.equal(registry.deleteMessages([replacement]), true);
    assert.deepEqual(registry.messages, []);
  });

  it("retains equivalent replacement solution records", () => {
    const first = { ...message("same"), solutions: [{ title: "fix", replaceWith: "fixed" }] };
    const replacement = { ...message("same"), solutions: [{ title: "fix", replaceWith: "fixed" }] };
    registry.set({ messages: [first], linter, buffer: null });
    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(updates.length, 1);
    assert.equal(registry.messages[0], first);
  });

  it("refreshes a lazy description for each replacement snapshot", async () => {
    const { resolveDescription } = require("../../lib/helpers");
    let detail = "old";
    const description = () => detail;
    const first = { ...message("same"), description };
    registry.set({ messages: [first], linter, buffer: null });
    assert.equal(await resolveDescription(first), "old");
    detail = "new";
    const replacement = { ...message("same"), description };
    registry.set({ messages: [replacement], linter, buffer: null });

    assert.deepEqual(updates[1].updated, [replacement]);
    assert.equal(await resolveDescription(registry.messages[0]), "new");
  });

  it("refreshes provider extension fields outside the diagnostic key", () => {
    const oldContext = { version: 1 };
    const first = { ...message("same"), context: oldContext };
    const replacement = { ...message("same"), context: { version: 2 } };
    registry.set({ messages: [first], linter, buffer: null });
    registry.set({ messages: [replacement], linter, buffer: null });

    assert.deepEqual(updates[1].updated, [first]);
    assert.equal(registry.messages[0], first);
    assert.equal(first.context, replacement.context);
    assert.equal(oldContext.version, 1);
    assert.equal(registry.messages[0].context.version, 2);
    assert.equal(registry.deleteMessages([first]), true);
    assert.deepEqual(registry.messages, []);
  });

  it("retains an unchanged extension reference without another notification", () => {
    const context = { version: 1 };
    const first = { ...message("same"), context };
    registry.set({ messages: [first], linter, buffer: null });
    registry.set({ messages: [{ ...message("same"), context }], linter, buffer: null });

    assert.equal(updates.length, 1);
    assert.equal(registry.messages[0], first);
  });

  it("removes omitted writable extension fields from the canonical record", () => {
    const first = { ...message("same"), context: { version: 1 } };
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [message("same")], linter, buffer: null });

    assert.equal(registry.messages[0], first);
    assert.equal(Object.hasOwn(first, "context"), false);
    assert.deepEqual(updates[1].updated, [first]);
  });

  it("reconciles writable non-enumerable and symbolic extensions", () => {
    const symbol = Symbol("extension");
    const first = message("same");
    const replacement = message("same");
    Object.defineProperty(first, "hidden", { value: "old", writable: true, configurable: true });
    Object.defineProperty(replacement, "hidden", {
      value: "new",
      writable: true,
      configurable: true,
    });
    first[symbol] = "old";
    replacement[symbol] = "new";
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], first);
    assert.equal(first.hidden, "new");
    assert.equal(first[symbol], "new");
    assert.equal(Object.getOwnPropertyDescriptor(first, "hidden").enumerable, false);
    assert.deepEqual(updates[1].updated, [first]);
  });

  it("replaces extension keys when their count stays the same", () => {
    const oldSymbol = Symbol("extension");
    const newSymbol = Symbol("extension");
    const first = { ...message("same"), removed: "old", [oldSymbol]: "old" };
    const replacement = { ...message("same"), added: "new", [newSymbol]: "new" };
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], first);
    assert.equal(Object.hasOwn(first, "removed"), false);
    assert.equal(Object.hasOwn(first, oldSymbol), false);
    assert.equal(first.added, "new");
    assert.equal(first[newSymbol], "new");
    assert.deepEqual(updates[1].updated, [first]);
  });

  it("refreshes extensions with the same keys in a different order", () => {
    const first = { ...message("same"), alpha: { value: "old" }, beta: "old" };
    const replacement = { ...message("same"), beta: "new", alpha: { value: "new" } };
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], first);
    assert.equal(first.alpha, replacement.alpha);
    assert.equal(first.beta, "new");
    assert.deepEqual(updates[1].updated, [first]);
  });

  it("keeps separate metadata for duplicated canonical object occurrences", () => {
    const original = { ...message("same"), context: { version: 0 } };
    const first = { ...message("same"), context: { version: 1 } };
    const second = { ...message("same"), context: { version: 2 } };
    registry.set({ messages: [original, original], linter, buffer: null });

    registry.set({ messages: [first, second], linter, buffer: null });

    assert.deepEqual(
      registry.messages.map((entry) => entry.context.version),
      [1, 2],
    );
    assert.equal(original.context.version, 0);
  });

  it("does not patch a location shared with an unchanged diagnostic", () => {
    const shared = {
      position: [
        [0, 0],
        [0, 1],
      ],
      extension: "old",
    };
    const first = { ...message("one"), location: shared };
    const other = { ...message("two"), location: shared };
    const replacement = {
      ...message("one"),
      location: {
        position: [
          [0, 0],
          [0, 1],
        ],
        extension: "new",
      },
    };
    registry.set({ messages: [first, other], linter, buffer: null });

    registry.set({ messages: [replacement, other], linter, buffer: null });

    assert.equal(registry.messages[0], replacement);
    assert.equal(other.location.extension, "old");
    assert.equal(first.location.extension, "old");
  });

  it("does not patch a target reused by a fresh incoming diagnostic", () => {
    const shared = {
      position: [
        [0, 0],
        [0, 1],
      ],
      extension: "old",
    };
    const first = { ...message("one"), location: shared };
    const other = {
      ...message("two"),
      location: {
        position: [
          [0, 0],
          [0, 1],
        ],
      },
    };
    const replacement = {
      ...message("one"),
      location: {
        position: [
          [0, 0],
          [0, 1],
        ],
        extension: "new",
      },
    };
    const incomingOther = {
      ...message("two"),
      location: shared,
      solutions: [{ title: "new fix" }],
    };
    registry.set({ messages: [first, other], linter, buffer: null });

    registry.set({ messages: [replacement, incomingOther], linter, buffer: null });

    assert.equal(registry.messages[0], replacement);
    assert.equal(registry.messages[1], incomingOther);
    assert.equal(incomingOther.location.extension, "old");
  });

  it("gathers extension changes before falling back for an incompatible field", () => {
    const first = { ...message("same"), context: "old" };
    Object.defineProperty(first, "locked", { value: "old" });
    const replacement = { ...message("same"), context: "new", locked: "new" };
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], replacement);
    assert.equal(first.context, "old");
    assert.equal(first.locked, "old");
  });

  it("uses the latest getter owner for provider extension fields", () => {
    const first = message("same");
    const replacement = message("same");
    Object.defineProperty(first, "context", { get: () => "old", configurable: true });
    Object.defineProperty(replacement, "context", { get: () => "new", configurable: true });
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], replacement);
    assert.equal(first.context, "old");
    assert.deepEqual(updates[1].updated, [replacement]);
  });

  it("does not invoke a rejected proxy's prototype trap", () => {
    const first = message("same");
    const prototypeTrap = mock.fn(() => {
      throw new Error("should not run");
    });
    const replacement = new Proxy(message("same"), { getPrototypeOf: prototypeTrap });
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(prototypeTrap.mock.callCount(), 0);
    assert.equal(registry.messages[0] === replacement, true);
  });

  it("retains equivalent plain diagnostic records from another JavaScript realm", () => {
    const vm = require("node:vm");
    const first = vm.runInNewContext("({key:'same',excerpt:'same'})");
    const replacement = vm.runInNewContext("({key:'same',excerpt:'same'})");
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(updates.length, 1);
    assert.equal(registry.messages[0] === first, true);
  });

  it("keeps fresh owners for declared getter payloads", () => {
    const first = message("same");
    const replacement = message("same");
    let nextTitle = "fix";
    Object.defineProperty(first, "solutions", { get: () => [{ title: "fix" }] });
    Object.defineProperty(replacement, "solutions", { get: () => [{ title: nextTitle }] });
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], replacement);
    nextTitle = "new fix";
    assert.equal(registry.messages[0].solutions[0].title, "new fix");
  });

  it("uses fresh opaque location owners even when snapshot coordinates match", () => {
    class Location {
      #detail;
      constructor(detail) {
        this.file = "/opaque.js";
        this.position = [
          [0, 0],
          [0, 1],
        ];
        this.#detail = detail;
      }
      get detail() {
        return this.#detail;
      }
    }
    const first = { ...message("same"), location: new Location("old") };
    const replacement = { ...message("same"), location: new Location("new") };
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.equal(registry.messages[0], replacement);
    assert.equal(registry.messages[0].location.detail, "new");
  });

  it("removes omitted non-enumerable and symbolic writable extensions", () => {
    const symbol = Symbol("extension");
    const first = message("same");
    Object.defineProperty(first, "hidden", { value: "old", configurable: true, writable: true });
    first[symbol] = "old";
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [message("same")], linter, buffer: null });

    assert.equal(registry.messages[0], first);
    assert.equal(Object.hasOwn(first, "hidden"), false);
    assert.equal(Object.hasOwn(first, symbol), false);
    assert.deepEqual(updates[1].updated, [first]);
  });

  it("preserves duplicate diagnostic counts when snapshots change", () => {
    const first = message("same");
    registry.set({ messages: [first], linter, buffer: null });
    registry.set({ messages: [message("same"), message("same")], linter, buffer: null });

    assert.equal(registry.messages.length, 2);
    assert.equal(updates[1].added.length, 1);
    assert.equal(updates[1].removed.length, 0);
    const canonical = registry.messages[0];
    registry.set({ messages: [message("same")], linter, buffer: null });

    assert.equal(registry.messages.length, 1);
    assert.equal(registry.messages[0], canonical);
    assert.equal(updates[2].removed.length, 1);
  });

  it("reports same-key snapshot ordering changes", () => {
    const first = message("one");
    const second = message("two");
    registry.set({ messages: [first, second], linter, buffer: null });
    registry.set({ messages: [message("two"), message("one")], linter, buffer: null });

    assert.deepEqual(registry.messages, [second, first]);
    assert.deepEqual(updates[1].added, []);
    assert.deepEqual(updates[1].removed, []);
    assert.deepEqual(updates[1].updated, [second, first]);
  });

  it("delivers a reentrant deletion after the addition to every subscriber", () => {
    const received = [];
    registry.onDidUpdateMessages((difference) => {
      if (difference.added.length) registry.deleteMessages(difference.added);
    });
    registry.onDidUpdateMessages((difference) => {
      received.push(difference.added.length ? "added" : "removed");
    });

    registry.set({ messages: [message("one")], linter, buffer: null });

    assert.deepEqual(received, ["added", "removed"]);
    assert.deepEqual(registry.messages, []);
  });

  it("accepts a reentrant publication after its provider was cleared", () => {
    let replaced = false;
    registry.onDidUpdateMessages(() => {
      if (replaced) return;
      replaced = true;
      registry.deleteByLinter(linter);
      registry.set({ messages: [message("two")], linter, buffer: null });
    });

    registry.set({ messages: [message("one")], linter, buffer: null });

    assert.deepEqual(
      registry.messages.map((entry) => entry.excerpt),
      ["two"],
    );
  });

  it("forwards affected-file hints while publishing the full message set", () => {
    const first = message("one");
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({
      messages: [message("one"), message("two")],
      linter,
      buffer: null,
      affectedFiles: ["/changed.py"],
    });

    assert.deepEqual(updates[1].affectedFiles, ["/changed.py"]);
    assert.equal(updates[1].messages.length, 2);
    assert.ok(updates[1].messages.includes(first));
  });

  it("refreshes non-enumerable declared payload fields", () => {
    const first = message("same");
    const replacement = message("same");
    Object.defineProperty(first, "solutions", { value: [{ title: "old" }] });
    Object.defineProperty(replacement, "solutions", { value: [{ title: "new" }] });
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.deepEqual(updates[1].updated, [replacement]);
    assert.equal(registry.messages[0].solutions[0].title, "new");
  });

  it("reports removal of a non-enumerable lazy description", () => {
    const first = message("same");
    Object.defineProperty(first, "description", { value: () => "old" });
    const replacement = message("same");
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.deepEqual(updates[1].updated, [replacement]);
    assert.equal(registry.messages[0].description, undefined);
  });

  it("refreshes payload exposed by provider-owned prototype getters", () => {
    class Diagnostic {
      constructor(title) {
        this.key = "same";
        this.excerpt = "same";
        this.title = title;
      }

      get solutions() {
        return [{ title: this.title }];
      }
    }
    const first = new Diagnostic("old");
    const replacement = new Diagnostic("new");
    registry.set({ messages: [first], linter, buffer: null });

    registry.set({ messages: [replacement], linter, buffer: null });

    assert.deepEqual(updates[1].updated, [replacement]);
    assert.equal(registry.messages[0].solutions[0].title, "new");
  });

  it("unions pending file hints from reentrant snapshots", () => {
    let replaced = false;
    registry.onDidUpdateMessages(() => {
      if (replaced) return;
      replaced = true;
      registry.set({
        messages: [message("x")],
        linter,
        buffer: null,
        affectedFiles: ["/x.py"],
      });
      registry.set({
        messages: [message("x"), message("y")],
        linter,
        buffer: null,
        affectedFiles: ["/y.py"],
      });
    });

    registry.set({ messages: [message("first")], linter, buffer: null });

    assert.deepEqual(updates[1].affectedFiles, ["/x.py", "/y.py"]);
  });

  it("includes other entries' removed files beside a publication hint", () => {
    const otherLinter = { name: "other" };
    const other = { ...message("other"), location: { normalizedFile: "/other.py" } };
    registry.set({ messages: [other], linter: otherLinter, buffer: null });
    let replaced = false;
    registry.onDidUpdateMessages(() => {
      if (replaced) return;
      replaced = true;
      registry.deleteByLinter(otherLinter);
      registry.set({
        messages: [message("new")],
        linter,
        buffer: null,
        affectedFiles: ["/changed.py"],
      });
    });

    registry.set({ messages: [message("first")], linter, buffer: null });

    assert.ok(updates[2].affectedFiles.includes("/changed.py"));
    assert.ok(updates[2].affectedFiles.includes("/other.py"));
  });
});
