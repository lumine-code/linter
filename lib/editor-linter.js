const { Emitter, CompositeDisposable, Disposable } = require("lumine");
const { debounce } = require("./util");

const DEBOUNCE_SAVE_MS = 50;
const DEBOUNCE_CHANGE_DEFAULT_MS = 300;

class EditorLinter {
  constructor(editor) {
    this.emitter = new Emitter();
    this.subscriptions = new CompositeDisposable();
    if (!lumine.workspace.isTextEditor(editor)) {
      throw new Error("EditorLinter expects a valid TextEditor");
    }
    const editorBuffer = editor.getBuffer();
    this.editor = editor;

    const lintOnChange = () => this.lint("change");
    const lintOnSave = debounce(() => this.lint("save"), DEBOUNCE_SAVE_MS, { leading: true });
    // Keep one listener per view. Only the timer changes with the setting.
    this.currentBufferChangeSubscription = editorBuffer.onDidChange(() =>
      this.currentDebouncedChangeHandler?.(),
    );

    this.subscriptions.add(
      this.currentBufferChangeSubscription,
      this.editor.onDidDestroy(() => this.dispose()),
      this.editor.onDidSave(lintOnSave),
      this.editor.onDidChangeGrammar(() => this.lint("grammar")),
      editorBuffer.onDidReload(lintOnSave),
      new Disposable(() => lintOnSave.cancel()),
      lumine.config.observe("linter.lintOnChangeInterval", (interval) => {
        if (this.disposed) return;
        this.currentDebouncedChangeHandler?.cancel();
        this.currentDebouncedChangeHandler = debounce(
          lintOnChange,
          interval ?? DEBOUNCE_CHANGE_DEFAULT_MS,
        );
      }),
    );
  }

  getEditor() {
    return this.editor;
  }

  lint(trigger = "manual") {
    this.emitter.emit("should-lint", trigger);
  }

  onShouldLint(callback) {
    return this.emitter.on("should-lint", callback);
  }

  onDidDestroy(callback) {
    return this.emitter.on("did-destroy", callback);
  }

  dispose() {
    // The editor's own destroy, the registry's teardown and a `linter.editors`
    // registration being disposed can each land here; only the first counts.
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.emitter.emit("did-destroy");
    this.currentDebouncedChangeHandler?.cancel();
    this.currentDebouncedChangeHandler = null;
    this.subscriptions.dispose();
    this.currentBufferChangeSubscription = null;
    this.emitter.dispose();
  }
}

module.exports = EditorLinter;
