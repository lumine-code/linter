const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const timers = require("node:timers");

describe("Indie prepared publication integration", () => {
  const file = "/prepared-indie.py";
  const otherFile = "/prepared-other.py";
  let registry, delegate, updates, hooks, linter, pending;
  const message = (excerpt, path = file) => ({
    severity: "warning",
    excerpt,
    location: {
      file: path,
      position: [
        [0, 0],
        [0, 1],
      ],
    },
  });
  const until = async (condition) => {
    for (let turn = 0; turn < 500; turn++) {
      if (condition()) return;
      await new Promise((resolve) => timers.setImmediate(resolve));
    }
    throw new Error("The publication did not reach its preparation hook");
  };
  const start = (messages, options) => {
    const result = delegate.setMessagesAsync(file, messages, options);
    pending.push(result);
    return result;
  };
  const finish = (index, token = Object.freeze({})) => {
    hooks[index].resolve(token);
    return token;
  };

  beforeEach(() => {
    pending = [];
    hooks = [];
    updates = [];
    const IndieRegistry = require("../../lib/indie-registry");
    registry = new IndieRegistry(
      (event, work) =>
        new Promise((resolve, reject) => {
          hooks.push({ event, work, resolve, reject });
        }),
    );
    delegate = registry.register({ name: "prepared integration" }, 2);
    registry.onDidUpdate((event) => updates.push(event));
  });

  afterEach(async () => {
    registry.dispose();
    linter?.dispose();
    linter = null;
    for (const hook of hooks) hook.resolve(null);
    await Promise.allSettled(pending);
  });

  it("hands the same combined snapshot, affected files and token through the registry", async () => {
    delegate.setMessages(otherFile, [message("other", otherFile)]);
    updates.length = 0;
    const work = start([message("new")]);
    await until(() => hooks.length === 1);
    assert.equal(updates.length, 0);
    assert.deepEqual(
      delegate.getMessages().map((item) => item.excerpt),
      ["other"],
    );
    assert.equal(hooks[0].event.linter, delegate);
    assert.equal(hooks[0].work.current(), true);
    const token = finish(0);
    assert.equal(await work, true);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].messages, hooks[0].event.messages);
    assert.equal(updates[0].affectedFiles, hooks[0].event.affectedFiles);
    assert.equal(updates[0].preparation, token);
    assert.deepEqual(
      updates[0].messages.map((item) => item.excerpt),
      ["other", "new"],
    );
    assert.deepEqual(Object.keys(updates[0].messages), ["0", "1"]);
  });

  it("releases the caller before a cancelled hook rejects without publishing", async () => {
    const controller = new AbortController();
    const work = start([message("cancelled")], { signal: controller.signal });
    await until(() => hooks.length === 1);
    controller.abort();
    assert.equal(hooks[0].work.current(), false);
    assert.equal(await work, false);
    hooks[0].reject(new Error("obsolete preparation"));
    await Promise.resolve();
    assert.deepEqual(delegate.getMessages(), []);
    assert.deepEqual(updates, []);
    assert.equal(delegate.pendingPreparations.size, 0);
  });

  it("keeps a newer synchronous clear authoritative over a pending hook", async () => {
    const work = start([message("cancelled")]);
    await until(() => hooks.length === 1);
    delegate.setMessages(file, []);
    assert.equal(hooks[0].work.current(), false);
    assert.equal(await work, false);
    finish(0);
    await Promise.resolve();
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].messages, []);
    assert.equal(updates[0].preparation, undefined);
  });

  it("reprepares after another file changes while the combined snapshot is pending", async () => {
    delegate.setMessages(otherFile, [message("old other", otherFile)]);
    const work = start([message("new")]);
    await until(() => hooks.length === 1);
    delegate.setMessages(otherFile, [message("latest other", otherFile)]);
    const oldToken = finish(0);
    await until(() => hooks.length === 2);
    assert.notEqual(hooks[1].event.messages, hooks[0].event.messages);
    assert.deepEqual(
      hooks[1].event.messages.map((item) => item.excerpt),
      ["latest other", "new"],
    );
    const token = finish(1);
    assert.equal(await work, true);
    assert.equal(updates.at(-1).preparation, token);
    assert.equal(
      updates.every((event) => event.preparation !== oldToken),
      true,
    );
    assert.deepEqual(
      delegate.getMessages().map((item) => item.excerpt),
      ["latest other", "new"],
    );
  });

  it("reprepares when another file is removed during preparation", async () => {
    delegate.setMessages(otherFile, [message("removed", otherFile)]);
    const work = start([message("new")]);
    await until(() => hooks.length === 1);
    delegate.deleteFilePath(otherFile);
    finish(0);
    await until(() => hooks.length === 2);
    assert.deepEqual(
      hooks[1].event.messages.map((item) => item.excerpt),
      ["new"],
    );
    finish(1);
    assert.equal(await work, true);
    assert.deepEqual(
      delegate.getMessages().map((item) => item.excerpt),
      ["new"],
    );
  });

  it("propagates hook failure without committing and permits a later publication", async () => {
    delegate.setMessages(file, [message("old")]);
    updates.length = 0;
    const work = start([message("failed")]);
    const failure = new Error("preparation failed");
    const observed = work.catch((error) => error);
    await until(() => hooks.length === 1);
    hooks[0].reject(failure);
    assert.equal(await observed, failure);
    assert.deepEqual(
      delegate.getMessages().map((item) => item.excerpt),
      ["old"],
    );
    assert.equal(delegate.pendingPreparations.size, 0);
    assert.deepEqual(updates, []);
    const next = start([message("recovered")]);
    await until(() => hooks.length === 2);
    finish(1);
    assert.equal(await next, true);
    assert.deepEqual(
      delegate.getMessages().map((item) => item.excerpt),
      ["recovered"],
    );
  });

  it("retires a hook when its delegate and registry are disposed", async () => {
    const work = start([message("retired")]);
    await until(() => hooks.length === 1);
    registry.dispose();
    assert.equal(hooks[0].work.current(), false);
    finish(0);
    assert.equal(await work, false);
    assert.deepEqual(updates, []);
    assert.deepEqual(delegate.getMessages(), []);
    assert.equal(delegate.pendingPreparations.size, 0);
  });

  it("keeps the synchronous API synchronous and does not invoke preparation", () => {
    delegate.setMessages(file, [message("sync")]);
    assert.deepEqual(hooks, []);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].messages[0].excerpt, "sync");
    assert.equal(updates[0].preparation, undefined);
  });

  it("accepts a null preparation as the explicit synchronous fallback", async () => {
    const work = start([message("fallback")]);
    await until(() => hooks.length === 1);
    finish(0, null);
    assert.equal(await work, true);
    assert.equal(updates[0].preparation, undefined);
    assert.equal(delegate.getMessages()[0].excerpt, "fallback");
  });

  it("uses the prepared diff across the real bootstrap and message registry", async () => {
    linter = new (require("../../lib/bootstrap").Linter)();
    const indie = linter.addIndie({ name: "bootstrap prepared integration" });
    indie.setMessages(file, [message("old")]);
    const helpers = require("../../lib/helpers");
    mock.method(helpers, "flagMessages");
    mock.method(linter.registryMessages, "prepare");
    mock.method(linter.registryMessages, "set");
    const work = indie.setMessagesAsync(file, [message("new")]);
    pending.push(work);
    assert.equal(await work, true);
    assert.equal(linter.registryMessages.prepare.mock.callCount(), 1);
    const prepared = linter.registryMessages.prepare.mock.calls.at(-1).arguments[0];
    const published = linter.registryMessages.set.mock.calls.at(-1).arguments[0];
    assert.equal(published.messages, prepared.messages);
    assert.equal(published.affectedFiles, prepared.affectedFiles);
    assert.ok(published.preparation);
    assert.equal(helpers.flagMessages.mock.callCount(), 0);
    assert.deepEqual(
      linter.registryMessages.messages.map((item) => item.excerpt),
      ["new"],
    );
  });
});
