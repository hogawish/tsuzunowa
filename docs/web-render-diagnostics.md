# Investigating a blank Web tab

Enable the recorder before reproducing the problem. In the console of the
affected origin, run the following, then reload the test tab once.

```js
localStorage.setItem('tsuzunowa:render-diagnostics', '1')
```

The flag is shared by tabs on the same origin. Each newly loaded tab has
its own in-memory history. When the problem occurs, capture the affected
tab **before reloading or opening a replacement**. In Chrome DevTools:

```js
copy(JSON.stringify(window.__tsuzunowaDiagnostics.snapshot(), null, 2))
```

Save the snapshot privately. If possible capture another one five seconds
later and note the build, whether the tab was visible, and whether it was
open during deployment. If the console is unresponsive, collect a browser
performance trace once it responds. A tab loaded without the flag cannot
reconstruct earlier events.

To turn recording off for future loads, remove the flag. Reload each
diagnostic tab after saving its evidence.

```js
localStorage.removeItem('tsuzunowa:render-diagnostics')
```

## Reading the snapshot

Times are milliseconds relative to the tab's performance time origin.
The first 40 distinct marks and 200 most recent events are retained.
No query arguments, result contents, page identifiers, SQL, paths, error
messages or stacks are recorded. The application does not upload snapshots.

- Compare entry, loading-commit, paint and root state. A React commit or
  nonempty root does not guarantee visible content. Entry runs after module
  evaluation. Buffered paint and long-task entries depend on browser support.
- Compare worker-lock-requested and worker-lock-acquired. A follower can
  reach connection-ready without owning the lock. In that case inspect the
  owner tab separately. An early worker crash can precede the opt-in handshake.
- On the owner, compare bootstrap, migration, init, workspace pool and open
  marks. More than one workspace can produce multiple pairs. Milestones are
  first occurrences, so use events to examine reconnects.
- Compare preload, document-loading, document-ready and editor-commit.
  Review pending counts and oldest ages alongside rejected requests and
  completions taking at least one second. These timings include scheduling
  and IPC. They do not isolate SQL execution or prove a worker crashed.
- Check visibility and main-thread delay together. The one-second timer
  samples only visible periods and records delays of at least 50 ms.
  Browser-level errors may be unrelated to the application.

The recorder does not retry requests, alter lock ownership or change
the recovery policy. Keep raw performance traces separate from this
summary because traces can contain sensitive data.
