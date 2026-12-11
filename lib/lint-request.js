const { CompositeDisposable, waitWithSignal } = require("lumine");

const CANCELLED = Symbol("cancelled lint operation");

function errorText(error) {
  try {
    return error instanceof Error && typeof error.message === "string"
      ? error.message
      : String(error);
  } catch {
    return "The operation failed with an unreadable error";
  }
}

function outcome(status, reason = null, providers = [], error) {
  const result = { status, reason, providers: providers.map((provider) => ({ ...provider })) };
  if (error !== undefined) result.error = errorText(error);
  return result;
}

function validateOptions(options) {
  if (options === undefined) return undefined;
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("Lint options must be an object");
  }
  const { signal } = options;
  if (
    signal !== undefined &&
    (!signal ||
      typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" ||
      typeof signal.removeEventListener !== "function")
  ) {
    throw new TypeError("Lint signal must be an AbortSignal");
  }
  return signal;
}

// A request owns cancellation and observation, never the caller's model. The
// same primitive also retires an individual provider without cancelling its
// siblings. Late promise settlements always have rejection handlers attached.
class LintRequest {
  constructor({ buffer, editor, signal, id } = {}) {
    this.id = id;
    this.buffer = buffer;
    this.editor = editor;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.subscriptions = new CompositeDisposable();
    this.closed = false;
    if (buffer) {
      this.input = {
        text: buffer.getTextSnapshot(),
        filePath: buffer.getPath(),
        grammar: buffer.getLanguageMode().grammar,
        encoding: buffer.getEncoding(),
      };
      this.subscriptions.add(
        buffer.onDidChange(() => this.cancel("changed")),
        buffer.onDidChangePath(() => this.cancel("path-changed")),
        buffer.onDidChangeEncoding(() => this.cancel("encoding-changed")),
        buffer.onDidChangeLanguageMode(() => this.cancel("grammar-changed")),
        buffer.onDidDestroy(() => this.cancel("destroyed")),
      );
    }
    if (editor) this.observeEditor(editor);
    if (signal) this.link(signal, "aborted");
  }

  observeEditor(editor) {
    this.editor = editor;
    this.subscriptions.add(editor.onDidDestroy(() => this.cancel("destroyed")));
  }

  link(signal, reason) {
    const cancel = () => this.cancel(reason ?? signal.reason ?? "cancelled");
    signal.addEventListener("abort", cancel, { once: true });
    this.subscriptions.add({ dispose: () => signal.removeEventListener("abort", cancel) });
    if (signal.aborted) cancel();
  }

  get reason() {
    return this.signal.reason ?? null;
  }

  cancel(reason) {
    if (!this.closed) this.controller.abort(reason);
  }

  isCurrent() {
    return !this.closed && !this.signal.aborted;
  }

  async wait(value, { timeout, timeoutReason = "timeout" } = {}) {
    let timer;
    if (timeout !== undefined && !this.signal.aborted) {
      timer = setTimeout(() => this.cancel(timeoutReason), timeout);
    }
    try {
      return await waitWithSignal(value, this.signal, () => CANCELLED);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.subscriptions.dispose();
    this.buffer = null;
    this.editor = null;
    this.input = null;
  }
}

module.exports = { LintRequest, CANCELLED, outcome, validateOptions, errorText };
