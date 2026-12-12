const { Emitter, CompositeDisposable, Disposable } = require("lumine");
const EditorLinter = require("./editor-linter");

// Two pane editors for the same buffer can have different cursors or preview
// policies. Resolve that tie in workspace order, even after a pane move.
function firstPaneEditor(registrations) {
  for (const pane of lumine.workspace.getPanes()) {
    for (const item of pane.getItems()) {
      const registration = registrations.get(item);
      if (registration?.automatic && registration.linter && !item.isDestroyed()) return item;
    }
  }
}

class EditorRegistry {
  constructor() {
    this.emitter = new Emitter();
    this.lintOnOpen = true;
    this.subscriptions = new CompositeDisposable();
    this.editorLinters = new Map();
    // Pausing a buffer retires its linters, but every pane and explicit lease
    // must still be discoverable when the buffer is enabled again.
    this.buffers = new Map();
    this.disabledBuffers = new WeakSet();
    this.subscriptions.add(
      this.emitter,
      lumine.config.observe("linter.lintOnOpen", (lintOnOpen) => {
        this.lintOnOpen = lintOnOpen;
      }),
    );
  }

  // Only pane items are discovered. A package builds editors of its own to
  // render a diff, a patch preview or a dock's input field with, and none of
  // those is a document; one that is — a commit box, a notebook's source
  // editor — is registered by its owner through the `linter.editors` service,
  // which acquires its own lease through `registerEditor`.
  activate() {
    if (this.disposed || this.active) return;
    this.active = true;
    const observation = lumine.workspace.observeTextEditors((textEditor) => {
      this.createFromTextEditor(textEditor);
    });
    // Discovery delivers existing editors synchronously. An observer can
    // deactivate the package before observeTextEditors returns its lease.
    if (this.disposed) observation.dispose();
    else this.subscriptions.add(observation);
  }

  get(textEditor) {
    return this.editorLinters.get(textEditor);
  }

  getEditorForBuffer(buffer) {
    const group = this.buffers.get(buffer);
    if (!group?.active || this.disposed) return;
    let paneEditor, embedded;
    for (const { editor, automatic, linter } of group.registrations.values()) {
      if (!linter || editor.isDestroyed()) continue;
      if (!automatic) {
        embedded ??= editor;
      } else if (!paneEditor) {
        paneEditor = editor;
      } else {
        return firstPaneEditor(group.registrations) ?? paneEditor;
      }
    }
    return paneEditor ?? embedded;
  }

  onDidDisableBuffer(callback) {
    return this.emitter.on("did-disable-buffer", callback);
  }

  createFromTextEditor(textEditor) {
    const registration = this.getOrCreateRegistration(textEditor);
    if (!registration) return null;
    // Pane discovery is one registry-owned enrollment, regardless of how
    // many explicit service consumers also borrow the same editor.
    registration.automatic = true;
    return this.ensureEditorLinter(registration);
  }

  registerEditor(textEditor) {
    const registration = this.getOrCreateRegistration(textEditor);
    if (!registration) return new Disposable();
    const lease = {};
    registration.leases.add(lease);
    this.ensureEditorLinter(registration);
    return new Disposable(() => {
      if (registration.retired || !registration.leases.delete(lease)) return;
      if (!registration.automatic && registration.leases.size === 0) {
        this.retireRegistration(registration);
      }
    });
  }

  getOrCreateRegistration(textEditor) {
    if (this.disposed || !lumine.workspace.isTextEditor(textEditor) || textEditor.isDestroyed()) {
      return null;
    }
    const buffer = textEditor.getBuffer();
    let group = this.buffers.get(buffer);
    if (!group) {
      group = { registrations: new Map(), active: 0 };
      this.buffers.set(buffer, group);
    }
    let registration = group.registrations.get(textEditor);
    if (registration) return registration;
    registration = {
      editor: textEditor,
      automatic: false,
      leases: new Set(),
      linter: null,
      retired: false,
      destroySubscription: null,
    };
    group.registrations.set(textEditor, registration);
    registration.destroySubscription = textEditor.onDidDestroy(() =>
      this.retireRegistration(registration),
    );
    return registration;
  }

  ensureEditorLinter(registration) {
    if (this.disposed || registration.retired) return null;
    const textEditor = registration.editor;
    const buffer = textEditor.getBuffer();
    if (textEditor.isDestroyed() || this.isBufferDisabled(buffer)) return null;
    if (registration.linter) return registration.linter;
    const group = this.buffers.get(buffer);
    const editorLinter = new EditorLinter(textEditor);
    registration.linter = editorLinter;
    group.active++;
    editorLinter.onDidDestroy(() => {
      if (registration.linter !== editorLinter) return;
      registration.linter = null;
      group.active--;
      this.editorLinters.delete(textEditor);
    });
    this.editorLinters.set(textEditor, editorLinter);
    this.emitter.emit("observe", editorLinter);
    if (this.lintOnOpen && registration.linter === editorLinter) editorLinter.lint();
    return registration.linter;
  }

  retireRegistration(registration) {
    if (registration.retired) return;
    registration.retired = true;
    const buffer = registration.editor.getBuffer();
    const group = this.buffers.get(buffer);
    group.registrations.delete(registration.editor);
    if (!group.registrations.size) this.buffers.delete(buffer);
    registration.leases.clear();
    registration.destroySubscription?.dispose();
    registration.destroySubscription = null;
    registration.linter?.dispose();
    registration.linter = null;
    registration.editor = null;
  }

  isBufferDisabled(buffer) {
    return this.disabledBuffers.has(buffer);
  }

  isTextEditorDisabled(textEditor) {
    return this.isBufferDisabled(textEditor.getBuffer());
  }

  disableTextEditorBuffer(textEditor) {
    const buffer = textEditor.getBuffer();
    if (this.disposed || this.disabledBuffers.has(buffer)) return;
    this.disabledBuffers.add(buffer);
    this.emitter.emit("did-disable-buffer", buffer);
    for (const registration of this.buffers.get(buffer)?.registrations.values() ?? []) {
      // Disabling or retiring any one view can synchronously re-enable all.
      if (!this.isBufferDisabled(buffer)) break;
      registration.linter?.dispose();
    }
  }

  enableTextEditorBuffer(textEditor) {
    const buffer = textEditor.getBuffer();
    if (this.disposed || !this.disabledBuffers.delete(buffer)) return;
    for (const registration of this.buffers.get(buffer)?.registrations.values() ?? []) {
      this.ensureEditorLinter(registration);
    }
  }

  hasSibling(editorLinter) {
    const editor = editorLinter.getEditor();
    const active = this.buffers.get(editor.getBuffer())?.active ?? 0;
    return active > (this.editorLinters.get(editor) === editorLinter ? 1 : 0);
  }

  shouldLintOnOpen() {
    return this.lintOnOpen;
  }

  lintEditors() {
    for (const editorLinter of this.editorLinters.values()) {
      editorLinter.lint();
    }
  }

  observe(callback) {
    if (this.disposed) return new Disposable();
    const notify = (linter) => {
      if (!linter.disposed) callback(linter);
    };
    const subscription = this.emitter.on("observe", notify);
    try {
      for (const linter of [...this.editorLinters.values()]) notify(linter);
    } catch (error) {
      subscription.dispose();
      throw error;
    }
    return subscription;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const group of this.buffers.values()) {
      for (const registration of group.registrations.values())
        this.retireRegistration(registration);
    }
    this.subscriptions.dispose();
  }
}

module.exports = EditorRegistry;
