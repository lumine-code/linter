const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const timers = require("node:timers");

describe("Indie delegate asynchronous preparation", () => {
  let delegate, delegates, IndieDelegate;
  const filePath = "/indie-async.py";
  const message = (excerpt, file = filePath, row = 0) => ({
    severity: "warning",
    excerpt,
    location: {
      file,
      position: [
        [row, 0],
        [row, 1],
      ],
    },
  });
  const nextTurn = () => new Promise((resolve) => timers.setImmediate(resolve));
  const until = async (predicate) => {
    for (let turn = 0; turn < 500; turn++) {
      if (predicate()) return;
      await nextTurn();
    }
    throw new Error("Preparation did not reach the requested slice");
  };
  const forceSlices = () => {
    let elapsed = 0;
    mock.method(performance, "now", () => (elapsed += 5));
  };
  const batch = (count = 24, file = filePath) =>
    Array.from({ length: count }, (_, index) => message(`message-${index}`, file, index));

  beforeEach(() => {
    IndieDelegate = require("../../lib/indie-delegate");
    delegate = new IndieDelegate({ name: "async-spec", markerInvalidation: "never" }, 2);
    delegates = [delegate];
    mock.method(lumine.notifications, "addWarning", () => {});
    mock.method(console, "debug", () => {});
  });
  afterEach(() => {
    for (const value of delegates) value.dispose();
  });

  it("does no report traversal before yielding and publishes one complete replacement", async () => {
    forceSlices();
    delegate.setMessages(filePath, [message("old")]);
    let reads = 0;
    const messages = batch();
    for (const entry of messages)
      Object.defineProperty(entry, "excerpt", {
        enumerable: true,
        get() {
          reads++;
          return "new";
        },
      });
    const updates = [];
    delegate.onDidUpdate((update) => updates.push(update));
    const pending = delegate.setMessagesAsync(filePath, messages);
    assert.equal(reads, 0);
    assert.equal(delegate.getMessages()[0].excerpt, "old");
    await until(() => reads > 0);
    assert.ok(reads < messages.length);
    assert.deepEqual(updates, []);
    assert.equal(delegate.getMessages()[0].excerpt, "old");
    assert.equal(await pending, true);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].length, messages.length);
    assert.equal(
      updates[0].every((entry) => entry.version === 2),
      true,
    );
    assert.deepEqual(updates[0].affectedFiles, [
      require("../../lib/helpers").normalizePath(filePath),
    ]);
  });

  it("matches synchronous normalized metadata and shares range conversions across slices", async () => {
    forceSlices();
    const { Range, Point } = require("lumine");
    const make = () =>
      Array.from({ length: 4 }, (_, row) => ({
        ...message("metadata", filePath, row),
        code: 0,
        source: "compiler",
        tags: ["deprecated", "unnecessary", "deprecated"],
        reference: { file: "/reference.py", position: [row, 2] },
        relatedInformation: [
          {
            message: "related",
            location: {
              file: "/related.py",
              position: [
                [row, 1],
                [row, 3],
              ],
            },
          },
        ],
      }));
    const sync = new IndieDelegate({ name: "async-spec", markerInvalidation: "never" }, 2);
    delegates.push(sync);
    sync.setMessages(filePath, make());
    const messages = make(),
      helpers = require("../../lib/helpers");
    mock.method(Range, "fromObject");
    mock.method(helpers, "createMessageNormalizer");
    assert.equal(await delegate.setMessagesAsync(filePath, messages), true);
    assert.deepEqual(delegate.getMessages(), sync.getMessages());
    assert.equal(Range.fromObject.mock.callCount(), 8);
    assert.equal(helpers.createMessageNormalizer.mock.callCount(), 1);
    assert.equal(
      messages.every(
        (entry) =>
          entry.location.position instanceof Range && entry.reference.position instanceof Point,
      ),
      true,
    );
    assert.equal(
      messages.every((entry) => helpers.getMarkerInvalidation(entry) === "never"),
      true,
    );
  });

  it("returns false with the same single validation warning and leaves the previous report intact", async () => {
    forceSlices();
    delegate.setMessages(filePath, [message("old")]);
    const invalid = () => [
      message("valid"),
      { ...message("invalid"), severity: "wrong", source: 12 },
    ];
    const sync = new IndieDelegate({ name: "async-spec" }, 2);
    delegates.push(sync);
    sync.setMessages(filePath, invalid());
    const warning = lumine.notifications.addWarning.mock.calls.at(-1).arguments;
    lumine.notifications.addWarning.mock.resetCalls();
    const entries = invalid();
    assert.equal(await delegate.setMessagesAsync(filePath, entries), false);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
    assert.deepEqual(lumine.notifications.addWarning.mock.calls.at(-1).arguments, warning);
    assert.equal(
      entries.every((entry) => entry.version === undefined),
      true,
    );
    assert.equal(delegate.getMessages()[0].excerpt, "old");
  });

  it("rejects proxy batches without reading their traps", async () => {
    const trap = mock.fn(() => {
      throw new Error("Unexpected proxy read");
    });
    const entries = new Proxy([], { get: trap });
    assert.equal(await delegate.setMessagesAsync(filePath, entries), false);
    assert.equal(trap.mock.callCount(), 0);
    assert.equal(lumine.notifications.addWarning.mock.callCount(), 1);
  });

  it("rejects invalid parameters and mismatched paths without replacing a report", async () => {
    delegate.setMessages(filePath, [message("old")]);
    await assert.rejects(delegate.setMessagesAsync(null, []), {
      message: "Invalid Parameters to setMessagesAsync()",
    });
    await assert.rejects(delegate.setMessagesAsync(filePath, null), {
      message: "Invalid Parameters to setMessagesAsync()",
    });
    const entries = [message("wrong file", "/other.py"), message("later")];
    await assert.rejects(delegate.setMessagesAsync(filePath, entries), {
      message: "message.location.file does not match the given filePath",
    });
    assert.equal(
      entries.every((entry) => entry.version === 2),
      true,
    );
    assert.equal(delegate.getMessages()[0].excerpt, "old");
  });

  for (const action of ["sync", "async", "delete", "clear", "all", "dispose", "abort"]) {
    it(`invalidates pending preparation on ${action}`, async () => {
      forceSlices();
      delegate.setMessages(filePath, [message("old")]);
      const controller = new AbortController();
      const pending = delegate.setMessagesAsync(filePath, batch(), { signal: controller.signal });
      await nextTurn();
      if (action === "sync") delegate.setMessages(filePath, [message("replacement")]);
      if (action === "async")
        assert.equal(await delegate.setMessagesAsync(filePath, [message("replacement")]), true);
      if (action === "delete") delegate.deleteFilePath(filePath);
      if (action === "clear") delegate.clearMessages();
      if (action === "all") delegate.setAllMessages([message("replacement")]);
      if (action === "dispose") delegate.dispose();
      if (action === "abort") controller.abort();
      assert.equal(await pending, false);
      const expected = ["sync", "async", "all"].includes(action)
        ? ["replacement"]
        : action === "abort"
          ? ["old"]
          : [];
      assert.deepEqual(
        delegate.getMessages().map((entry) => entry.excerpt),
        expected,
      );
      assert.equal(delegate.pendingPreparations.size, 0);
    });
  }

  it("deletes preparation even when the file has no published report yet", async () => {
    const updates = [];
    delegate.onDidUpdate((update) => updates.push(update));
    const pending = delegate.setMessagesAsync(filePath, batch());
    delegate.deleteFilePath(filePath);
    assert.equal(await pending, false);
    assert.deepEqual(updates, []);
  });

  it("uses the same normalized file identity for sync replacement and pending cancellation", async () => {
    const alias = process.platform === "win32" ? filePath.toUpperCase() : filePath;
    const pending = delegate.setMessagesAsync(filePath, batch());
    delegate.setMessages(alias, [message("replacement", alias)]);
    assert.equal(await pending, false);
    assert.deepEqual(
      delegate.getMessages().map((entry) => entry.excerpt),
      ["replacement"],
    );
  });

  it("keeps separate files independent and includes their latest reports in the committed snapshot", async () => {
    forceSlices();
    const other = "/other-async.py",
      messages = batch();
    const pending = delegate.setMessagesAsync(filePath, messages);
    delegate.setMessages(other, [message("other", other)]);
    const updates = [];
    delegate.onDidUpdate((update) => updates.push(update));
    assert.equal(await pending, true);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].length, messages.length + 1);
    assert.equal(updates[0][0].excerpt, "other");
    assert.deepEqual(updates[0].affectedFiles, [
      require("../../lib/helpers").normalizePath(filePath),
    ]);
  });

  it("aborts during normalization without leaking partially normalized entries into the current report", async () => {
    forceSlices();
    delegate.setMessages(filePath, [message("old")]);
    const entries = batch(),
      controller = new AbortController(),
      updates = [];
    delegate.onDidUpdate((update) => updates.push(update));
    const pending = delegate.setMessagesAsync(filePath, entries, { signal: controller.signal });
    await until(() => entries.some((entry) => entry.version === 2));
    assert.equal(
      entries.every((entry) => entry.version === 2),
      false,
    );
    controller.abort();
    assert.equal(await pending, false);
    assert.deepEqual(updates, []);
    assert.equal(delegate.getMessages()[0].excerpt, "old");
  });

  it("drops a caller-invalidated report between slices", async () => {
    forceSlices();
    let current = true;
    const pending = delegate.setMessagesAsync(filePath, batch(), { isCurrent: () => current });
    await nextTurn();
    current = false;
    assert.equal(await pending, false);
    assert.deepEqual(delegate.getMessages(), []);
  });

  it("does not let an already obsolete invocation supersede a valid preparation", async () => {
    forceSlices();
    const pending = delegate.setMessagesAsync(filePath, batch());
    assert.equal(
      await delegate.setMessagesAsync(filePath, [message("obsolete")], { isCurrent: () => false }),
      false,
    );
    assert.equal(await pending, true);
    assert.equal(delegate.getMessages().length, 24);
  });

  it("rechecks ownership after the caller predicate synchronously replaces the file", async () => {
    let replace = false;
    const pending = delegate.setMessagesAsync(filePath, batch(), {
      isCurrent: () => {
        if (replace) {
          replace = false;
          delegate.setMessages(filePath, [message("replacement")]);
        }
        return true;
      },
    });
    replace = true;
    assert.equal(await pending, false);
    assert.equal(delegate.getMessages()[0].excerpt, "replacement");
  });

  it("preserves a newer report published from the completed update callback", async () => {
    let replaced = false;
    delegate.onDidUpdate(() => {
      if (!replaced) {
        replaced = true;
        delegate.setMessages(filePath, [message("newer")]);
      }
    });
    assert.equal(await delegate.setMessagesAsync(filePath, [message("prepared")]), true);
    assert.equal(delegate.getMessages()[0].excerpt, "newer");
  });

  it("does not start a replacement preparation from a destruction callback", async () => {
    let replacement;
    delegate.onDidDestroy(() => {
      replacement = delegate.setMessagesAsync(filePath, [message("retired")]);
    });
    const pending = delegate.setMessagesAsync(filePath, batch());
    delegate.dispose();
    assert.equal(await pending, false);
    assert.equal(await replacement, false);
    assert.deepEqual(delegate.getMessages(), []);
    assert.equal(delegate.pendingPreparations.size, 0);
  });
});
