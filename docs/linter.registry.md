# linter.registry

A function that registers an "indie" linter: a package pushes messages to the linter whenever it likes, instead of waiting to be asked.

|             |                                                           |
| ----------- | --------------------------------------------------------- |
| Version     | `1.0.0`                                                   |
| Provided by | `provideLinterRegistry()` returning the register function |
| Consumed by | `consumeLinterRegistry(registerIndie)`                    |
| Owner       | [`linter`](https://github.com/lumine-code/linter)         |

Use this when you already have the diagnostics — a compiler you shell out to, a formatter, a language server — and only need somewhere to display them. When the linter should ask _you_ for messages about a specific editor, implement [`linter.provider`](linter.provider.md) instead.

## Registration

In your `package.json`:

```json
{
  "consumedServices": {
    "linter.registry": {
      "versions": { "^1.0.0": "consumeLinterRegistry" }
    }
  }
}
```

The service **is** a function, not an object with methods. Call it once per logical linter you want reported under its own name; it returns a delegate you keep for the lifetime of your package.

## Contract

```ts
type RegisterIndie = (config: IndieConfig) => IndieDelegate;

type IndieConfig = {
  name: string;
  deleteOnOpen?: boolean;
  markerInvalidation?: "touch" | "never";
};
```

`name` is required and must be a string; anything else raises a notification and **throws**. `deleteOnOpen` defaults to `false`. `markerInvalidation` defaults to `"touch"`.

The delegate:

| Member                                           | Description                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `name`                                           | The name you registered.                                                                                 |
| `setMessages(filePath, messages, options?)`      | Replaces the messages for one file. Every message's resolved subject path must match `filePath`.         |
| `setMessagesAsync(filePath, messages, options?)` | Optional asynchronous preparation of one complete per-file report; resolves to whether it was published. |
| `setAllMessages(messages)`                       | Replaces everything this delegate has published, re-bucketed by its resolved subject path.               |
| `deleteFilePath(filePath)`                       | Drops the messages for one file.                                                                         |
| `clearMessages()`                                | Drops all of them.                                                                                       |
| `getMessages()`                                  | The delegate's current messages, flattened.                                                              |
| `onDidUpdate(callback)`                          | Observes message publications. An omitted-only update can leave the message snapshot unchanged.          |
| `onDidDestroy(callback)`                         | Fires when the delegate is disposed.                                                                     |
| `dispose()`                                      | Unregisters the delegate and clears its messages.                                                        |

| Optional member           | Description                                                                            |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `isPathIgnored(filePath)` | Synchronously tests a file or directory path against the linter's current ignore glob. |

Messages take the same shape as for [`linter.provider`](linter.provider.md): `severity`, `excerpt`, and `location` with `position` and at least one of `file` or `buffer` are required; `tags`, `description`, `solutions`, `reference`, `url`, `icon`, and `linterName` are optional. An explicit file identifies the subject path; otherwise a named buffer supplies its current path. Buffer-only and path-only diagnostics for the same editor are both shown.

## Minimal example

```js
const { Disposable } = require("lumine");

module.exports = {
  consumeLinterRegistry(registerIndie) {
    this.indie = registerIndie({ name: "my-tool" });
    return new Disposable(() => {
      this.indie.dispose();
      this.indie = null;
    });
  },

  publish(filePath, findings) {
    this.indie.setMessages(
      filePath,
      findings.map((finding) => ({
        severity: "error",
        excerpt: finding.message,
        location: { file: filePath, position: finding.range },
      })),
    );
  },
};
```

## Behavior

An indie delegate is always project-scoped: its messages persist until you replace or clear them, and nothing re-runs on save or on change. Keeping them in step with the buffer is your job.

Project scanners can call `delegate.isPathIgnored?.(filePath)` to apply `linter.ignoreGlob`. Pass the whole path in its native format. Windows separators are converted to `/`, and backslashes in POSIX paths are preserved. Wildcards skip dot-prefixed path components unless the pattern matches those components explicitly. An empty glob, a missing path or a disposed delegate returns `false`. The query is optional and affects only the scanner choices that use it. Publication and scanner-specific exclusions remain independent of it.

Both per-file setters accept `options.omittedCount`, a nonnegative safe integer that defaults to zero. Set it to the number of findings excluded from this file's report by the producer's limits, including when no findings fit. The count is committed with the replacement and remains unchanged if preparation is cancelled or the report is rejected. Deleting a file clears its count. `clearMessages()`, `setAllMessages()` and disposal clear every count. The hub exposes counts separately from the reported messages and honors the same disabled-provider setting.

Registered delegates appear alongside classic providers in `linter:toggle-linter`, grouped by `name`. Disabling a provider hides its messages from every linter surface while the delegate continues storing updates. Enabling it immediately restores its latest snapshot without asking the producer to run again. The setting is persisted in `linter.disabledProviders`; it does not stop a language server or disable its other features.

Synchronous setters commit immediately; marker invalidation does not add an update delay. `setMessagesAsync`, when available, yields before preparation and validates, normalizes and compares ordinary diagnostic records in cooperative slices with a 4 ms work budget. It publishes the complete report once after preparation; subscribers never receive intermediate batches. The final update notification uses the same full snapshot and `affectedFiles` hint as `setMessages`. Any intervening registry update invalidates the prepared comparison, and an independent file update from the same delegate causes its combined snapshot to be prepared again. Custom accessors, provider-owned classes and changes to extension descriptors use the synchronous comparison path. Marker reconciliation and subscriber notifications remain synchronous at commit.

`setMessagesAsync(filePath, messages, { signal, isCurrent })` accepts an optional `AbortSignal` and an optional synchronous, side-effect-free `isCurrent()` predicate. It resolves to `true` after publication, or `false` if validation declines the report, preparation is cancelled, or its owner is no longer current. Invalid parameters and mismatched file paths reject the promise. Await the promise and handle rejection at the producer's request boundary. Each message is a cooperative work unit; synchronous getters and individual metadata transformations are not preempted, and the final subscriber notification is outside the preparation budget.

An accepted newer async or synchronous update for the same normalized file invalidates its pending preparation. Deleting that file also cancels preparation when no report has been published yet. `clearMessages`, `setAllMessages` and disposal invalidate all pending preparations; updates for unrelated files remain independent. An invocation already aborted or rejected by `isCurrent()` does not replace a valid preparation. Cancellation leaves the last published report in place unless an explicit clear, delete or replacement changes it.

The default `"touch"` retires a message as soon as an edit touches its inline range. It suits classic linters that recompute after typing stops, preventing their previous result from remaining visible during that delay.

`"never"` is for a source that owns complete snapshots, such as a language server. Its markers track buffer edits without absorbing text inserted at their boundaries, and remain visible until a later snapshot replaces or clears them. Such a producer must publish an empty array when a file has no diagnostics and clear its messages when the producer stops.

`setMessages` throws if `filePath` is not a string or `messages` is not an array, and again if any message's resolved subject path differs from `filePath` after filesystem normalization — the per-file bucket must be internally consistent. `setAllMessages` has no such constraint; it re-buckets by each message's own resolved subject path and can retain untitled buffer diagnostics.

Messages are validated on every `setMessages` and `setMessagesAsync`, and on `setAllMessages` only in dev mode or when the argument is not an array. Invalid messages raise `[Linter] Invalid Linter Result received` and the call is dropped, leaving the previous set in place.

The delegate normalizes messages **in place**, so do not pass shared or frozen objects.

For `setMessagesAsync`, pass a fresh owned array and owned message objects, keep them unchanged until the promise settles, and discard cancelled input rather than reusing its partially normalized objects. Check for the optional method when supporting older delegates; `setMessages` remains the synchronous fallback.

Calls on a disposed delegate are ignored rather than throwing, so a late callback after teardown is harmless.

## Teardown

Call `dispose()` on the delegate from the `Disposable` you return from `consumeLinterRegistry`. That removes its messages and fires `onDidDestroy`. Disposing the delegate does not clear your own reference — drop it yourself, as above.

## Versioning

`1.0.0` provided, `^1.0.0` consumed. A change that breaks this shape gets a new service name rather than a new major version, and both sides move in the same release.
