const { Emitter, CompositeDisposable, waitWithSignal } = require("lumine");
const { isProxy } = require("node:util").types;
const timers = require("node:timers");
const { normalizePath, DEFAULT_MARKER_INVALIDATION } = require("./message-metadata");
let messageHelpers;
const getHelpers = () => (messageHelpers ||= require("./helpers"));

function fileSnapshot(messages, filePath, preparation, affectedFiles = [filePath]) {
  // Keep the existing array callback shape. The internal registry can read the
  // additive hint without changing iteration or enumerable snapshot contents.
  Object.defineProperty(messages, "affectedFiles", { value: affectedFiles });
  if (preparation) Object.defineProperty(messages, "preparation", { value: preparation });
  return messages;
}

class IndieDelegate {
  constructor(indie, version, prepareUpdate) {
    this.scope = "project";
    this.emitter = new Emitter();
    this.messages = new Map();
    this.omittedCounts = new Map();
    this.totalOmittedCount = 0;
    this.messagesVersion = 0;
    this.prepareUpdate = prepareUpdate;
    this.pendingPreparations = new Map();
    this.subscriptions = new CompositeDisposable();
    this.indie = indie;
    this.version = version;
    this.deleteOnOpen = indie.deleteOnOpen || false;
    this.markerInvalidation = indie.markerInvalidation || DEFAULT_MARKER_INVALIDATION;
    this.subscriptions.add(this.emitter);
  }

  get name() {
    return this.indie.name;
  }

  isPathIgnored(filePath) {
    if (this.disposing || typeof filePath !== "string" || !filePath) return false;
    return getHelpers().matchesIgnoreGlob(filePath, lumine.config.get("linter.ignoreGlob"));
  }

  getMessages() {
    const out = [];
    this.messages.forEach((m) => {
      if (m.length) getHelpers().mergeArray(out, m);
    });
    return out;
  }

  getOmittedCount(file) {
    return file === undefined ? this.totalOmittedCount : this.omittedCounts.get(file) || 0;
  }

  replaceOmittedCount(file, count) {
    const previous = this.getOmittedCount(file);
    if (previous === count) return false;
    if (count) this.omittedCounts.set(file, count);
    else this.omittedCounts.delete(file);
    this.totalOmittedCount += count - previous;
    return true;
  }

  clearOmittedCounts() {
    const changed = this.omittedCounts.size > 0;
    this.omittedCounts.clear();
    this.totalOmittedCount = 0;
    return changed;
  }

  dropPublishedFile(key) {
    if (this.messages.delete(key)) this.messagesVersion++;
    return this.replaceOmittedCount(key, 0);
  }

  dropOpenFiles(files = this.messages.keys()) {
    let omittedChanged = false;
    for (const file of files) {
      if (!file || !this.messages.has(file)) continue;
      if (!lumine.workspace.getTextEditorsForPath(file).length) continue;
      if (this.dropPublishedFile(file)) omittedChanged = true;
    }
    return omittedChanged;
  }

  clearMessages() {
    if (!this.subscriptions.disposed) {
      this.cancelPreparations();
      this.messages.clear();
      this.messagesVersion++;
      const omittedChanged = this.clearOmittedCounts();
      this.emitter.emit("did-update", []);
      if (omittedChanged) this.emitter.emit("did-change-omitted-count");
    }
  }

  // Keyed by `normalizePath`, because the caller replacing or deleting a file's
  // messages is rarely the one that set them: an editor closing deletes by
  // `editor.getPath()`, while a language server set them under whatever it
  // spelled the same file as. Keyed raw, that delete misses and the messages
  // outlive the editor.
  deleteFilePath(filePath) {
    const key = normalizePath(filePath);
    this.cancelPreparation(key);
    if (this.subscriptions.disposed) return;
    const hadPublication = this.messages.has(key);
    const omittedChanged = this.dropPublishedFile(key);
    if (hadPublication) this.emitter.emit("did-update", fileSnapshot(this.getMessages(), key));
    if (omittedChanged) this.emitter.emit("did-change-omitted-count");
  }

  setMessages(filePath, messages = null, { omittedCount = 0 } = {}) {
    if (
      typeof filePath !== "string" ||
      !Array.isArray(messages) ||
      !Number.isSafeInteger(omittedCount) ||
      omittedCount < 0
    ) {
      throw new Error("Invalid Parameters to setMessages()");
    }
    if (this.subscriptions.disposed) return;
    const key = normalizePath(filePath);
    this.cancelPreparation(key);
    const positionCache = new WeakMap();
    const needsValidation = isProxy(messages) || messages.length > 0;
    if (needsValidation && !require("./validate").messages(this.name, messages, positionCache))
      return;
    // Normalized first, so the check below reads the path each message already
    // carries rather than spelling it out a second time.
    if (messages.length)
      getHelpers().normalizeMessages(this.name, messages, {
        markerInvalidation: this.markerInvalidation,
        positionCache,
      });
    messages.forEach(function (message) {
      // Compared the same way: a message spelling the same file differently is
      // not a mismatched message.
      if (message.location.normalizedFile !== key) {
        console.debug("[Linter-UI-Default] Expected File", filePath, "Message", message);
        throw new Error("message.location.file does not match the given filePath");
      }
    });
    this.publishFile(key, messages, omittedCount);
  }

  isOmissionOnly(key, messages, omittedCount) {
    return (
      !this.deleteOnOpen &&
      !messages.length &&
      !this.messages.get(key)?.length &&
      (omittedCount > 0 || this.omittedCounts.has(key))
    );
  }

  publishFile(key, messages, omittedCount, { snapshot, prepared, affectedFiles } = {}) {
    const omissionOnly = this.isOmissionOnly(key, messages, omittedCount);
    const omittedChanged = this.replaceOmittedCount(key, omittedCount);
    // A document can be cut entirely from a workspace report. Its count
    // does not require flattening the delegate's messages or diffing markers.
    if (!omissionOnly) {
      this.messages.set(key, messages);
      this.messagesVersion++;
      this.emitter.emit(
        "did-update",
        fileSnapshot(snapshot ?? this.getMessages(), key, prepared, affectedFiles),
      );
    }
    if (omittedChanged) this.emitter.emit("did-change-omitted-count");
  }

  cancelPreparation(key) {
    this.pendingPreparations.get(key)?.();
  }

  cancelPreparations() {
    for (const cancel of this.pendingPreparations.values()) cancel();
  }

  async setMessagesAsync(filePath, messages = null, { signal, isCurrent, omittedCount = 0 } = {}) {
    if (
      typeof filePath !== "string" ||
      !Array.isArray(messages) ||
      !Number.isSafeInteger(omittedCount) ||
      omittedCount < 0
    )
      throw new Error("Invalid Parameters to setMessagesAsync()");
    if (
      this.subscriptions.disposed ||
      this.disposing ||
      signal?.aborted ||
      (isCurrent && !isCurrent())
    )
      return false;
    const key = normalizePath(filePath);
    const linterName = this.name;
    const markerInvalidation = this.markerInvalidation;
    this.cancelPreparation(key);
    const preparation = new AbortController();
    const cancel = () => {
      if (this.pendingPreparations.get(key) === cancel) this.pendingPreparations.delete(key);
      preparation.abort();
    };
    this.pendingPreparations.set(key, cancel);
    const owned = () =>
      !this.subscriptions.disposed &&
      !this.disposing &&
      !signal?.aborted &&
      this.pendingPreparations.get(key) === cancel;
    const current = () => owned() && (!isCurrent || isCurrent()) && owned();
    let deadline = 0;
    const pause = async () => {
      if (!owned()) return false;
      const { promise, resolve } = Promise.withResolvers();
      const handle = timers.setImmediate(resolve);
      await waitWithSignal(promise, preparation.signal, () => timers.clearImmediate(handle));
      deadline = performance.now() + 4;
      return current();
    };
    const work = { current, yieldIfNeeded: () => (performance.now() >= deadline ? pause() : null) };
    try {
      signal?.addEventListener("abort", cancel, { once: true });
      // Defer even the first validation slice. The caller receives ownership
      // before any report-sized traversal or normalizer module initialization.
      if (!(await pause())) return false;
      const positionCache = new WeakMap();
      if (!(await require("./validate").messagesAsync(linterName, messages, positionCache, work)))
        return false;
      const normalize = getHelpers().createMessageNormalizer(linterName, {
        markerInvalidation,
        positionCache,
      });
      for (let index = 0, { length } = messages; index < length; index++) {
        if (!current()) return false;
        normalize(messages[index]);
        const yielding = work.yieldIfNeeded();
        if (yielding && !(await yielding)) return false;
      }
      // Keep sync semantics: normalize the complete report before checking
      // whether every diagnostic belongs to this per-file bucket.
      for (let index = 0; index < messages.length; index++) {
        if (!current()) return false;
        const message = messages[index];
        if (message.location.normalizedFile !== key) {
          console.debug("[Linter-UI-Default] Expected File", filePath, "Message", message);
          throw new Error("message.location.file does not match the given filePath");
        }
        const yielding = work.yieldIfNeeded();
        if (yielding && !(await yielding)) return false;
      }
      if (this.isOmissionOnly(key, messages, omittedCount)) {
        if (!current()) return false;
        this.pendingPreparations.delete(key);
        this.publishFile(key, messages, omittedCount);
        return true;
      }
      let snapshot, prepared;
      const affectedFiles = [key];
      do {
        if (!current()) return false;
        const version = this.messagesVersion;
        snapshot = [];
        for (const [file, entries] of this.messages) {
          getHelpers().mergeArray(snapshot, file === key ? messages : entries);
        }
        if (!this.messages.has(key)) getHelpers().mergeArray(snapshot, messages);
        if (this.prepareUpdate) {
          prepared = await waitWithSignal(
            this.prepareUpdate({ messages: snapshot, affectedFiles }, work),
            preparation.signal,
            () => null,
          );
        }
        if (!current()) return false;
        // Another file owned by this delegate can publish while the diff is
        // being prepared. Rebuild its combined snapshot instead of overwriting
        // that independent publication with the earlier view of the map.
        if (version === this.messagesVersion) break;
      } while (true);
      this.pendingPreparations.delete(key);
      this.publishFile(key, messages, omittedCount, { snapshot, prepared, affectedFiles });
      return true;
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (this.pendingPreparations.get(key) === cancel) this.pendingPreparations.delete(key);
    }
  }

  setAllMessages(messages, options) {
    if (this.subscriptions.disposed) {
      return;
    }
    this.cancelPreparations();
    if (!isProxy(messages) && Array.isArray(messages) && messages.length === 0) {
      this.messages.clear();
      this.messagesVersion++;
      const omittedChanged = this.clearOmittedCounts();
      this.emitter.emit("did-update", { messages: [], options });
      if (omittedChanged) this.emitter.emit("did-change-omitted-count");
      return;
    }
    let positionCache;
    if (!Array.isArray(messages) || lumine.window.isDevMode()) {
      positionCache = new WeakMap();
      if (!require("./validate").messages(this.name, messages, positionCache)) {
        return;
      }
    }
    getHelpers().normalizeMessages(this.name, messages, {
      markerInvalidation: this.markerInvalidation,
      positionCache,
    });
    this.messages.clear();
    this.messagesVersion++;
    const omittedChanged = this.clearOmittedCounts();
    for (let i = 0, { length } = messages; i < length; ++i) {
      const message = messages[i];
      const filePath = message.location.normalizedFile;
      let fileMessages = this.messages.get(filePath);
      if (!fileMessages) {
        this.messages.set(filePath, (fileMessages = []));
      }
      fileMessages.push(message);
    }
    this.emitter.emit("did-update", { messages: this.getMessages(), options });
    if (omittedChanged) this.emitter.emit("did-change-omitted-count");
  }

  onDidUpdate(callback) {
    return this.emitter.on("did-update", callback);
  }

  onDidChangeOmittedCount(callback) {
    return this.emitter.on("did-change-omitted-count", callback);
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  dispose() {
    this.disposing = true;
    this.cancelPreparations();
    this.emitter.emit("did-destroy");
    this.subscriptions.dispose();
    this.messages.clear();
    this.clearOmittedCounts();
  }
}

module.exports = IndieDelegate;
