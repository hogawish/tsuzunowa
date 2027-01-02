# Notion continuous sync: existing database fields (phase 1)

This increment adds opt-in, one-way **existing row field** synchronization after
browser ZIP import and a completed Notion API enrichment. It does not implement a
whole-Workspace migration or synchronize page bodies, attachments, new rows,
children, views, deletions or parent moves. Gallery restoration belongs to its
separate converter change.

## Browser flow

1. Finish ZIP import, inspect the enrichment preview, apply it and read it back.
2. Open the destination database. At the top, choose **Set up Notion field sync**,
   select a completed enrichment and **Save read-only baseline**.
3. Wait for the initial capture to finish. It stores the source and destination
   projections independently; it never reconciles their initial differences by
   writing. An incomplete initial capture cannot enable automatic sync.
4. Use **Preview changes only** for a report without destination writes or baseline
   advancement. **Sync now** fetches and compares current values again.
5. Choose **Follow Workspace** or **On** to enable automatic runs for that database.
   New targets start **Off**. Workspace settings has a master pause and a 60–86400
   second interval, default 300 seconds. Scheduling checks due targets every
   30 seconds; this is a requested cadence, not a completion-time guarantee.
6. Use Details to inspect the last complete source window, saved run and difference
   report, or explicitly remove the sync setup. Source comparison links remain
   available. Manual sync works while automatic sync is off.

Scope includes titles, existing CSV text columns backed by title/rich_text/number/
checkbox/select/status/url/email/phone_number, existing select/status options and
People Collaborator values. Source properties and destination definitions must
remain unchanged. Formula, relation, date-range, new options and schema edits
require a reviewed follow-up; they are not guessed or silently recreated.
Details lists the managed destination columns. Other source properties are recorded
as informational `sync-field-not-supported` differences; they do not block the
cursor for the supported subset.

## Identity, access and conflicts

The server copies the enrichment run's confirmed, unique source-row/destination
bindings. It validates the Notion data source's database owner and destination
database/Space/parent before adopting them. Client-visible provenance metadata
(`notion.id`, `notion.url`, `import.reservation`) is not an authorization grant.
This increment neither backfills that metadata nor trusts user-entered IDs as a
replacement for a verified binding.

Workspace admins manage the interval and master pause. An administrator with
current database editing access must explicitly approve a self/company-managed
read-only connection, the verified source/destination pair, and themselves as the
execution actor. The approval covers existing mapped record properties and
referenced People email lookup only. The setup screen identifies all three IDs;
new targets start OFF. This first increment deliberately binds the approving
actor; delegation to another user requires a new reviewed setup. Other database
editors can stop/remove a setup but cannot substitute themselves as its actor.
Both manual and background runs use that approved actor; every source read and
destination write boundary rechecks current membership, database/row editing
access, publication/lock state, connection state and policy version. A stopped,
deleted or replaced connection prevents further reads. People are matched by the
existing unique-email resolver and matched destination members are rechecked.
An inactive actor account also stops the run even if Workspace membership remains.
Source approval can be explicitly revoked by an administrator, including for an
orphaned database. Enabling sync does not restore revoked approval. Replacing the
token invalidates the saved approval even when the external bot is unchanged;
remove/recreate the setup and read-only baseline to approve the new credential.
Legacy/PAT connections without a verified bot/workspace identity retain their
one-time migration path but cannot start continuous sync. Explicit connection
revalidation can obtain a now-available identity from `/users/me`; names and
client-provided IDs are never used to infer an external workspace.

Each managed field has independent source and destination baselines. An unchanged
source field preserves a local edit. A changed source field updates only an
unchanged destination field; competing local edits are held with a difference
code. Clearing a field is distinct from missing/incomplete source evidence.
Previously unobserved fields do not acquire a writable baseline automatically.
A human can resolve a conflict to the source value; a later scan then confirms it.

A locked row is left alone, and the other rows go on. When Notion has a change
for it, the report lists the row as `sync-destination-locked`. Like a conflict,
this keeps the last complete source window, so the first sync after the row is
unlocked writes what Notion has by then. Until then each sync reads that window
again. The lock is checked in the transaction that writes the row. A locked
database pauses the whole sync as before.

Before a write, the server saves its intent, re-reads the source, checks the
destination with a compare-and-swap, and independently reads back the result.
A lost acknowledgement is reconciled against that intent, preserving node IDs
and avoiding duplicate values. Manual and periodic calls join one saved run for
the database. They share the existing PostgreSQL migration lease with enrichment.
The final attribute write runs in a local transaction that locks the target grant,
connection identity, run/policy, actor account/membership, group grants and current
ancestry before checking database and record editing permission again. No HTTP is
performed inside it. ACL/revocation changes either commit first and are observed,
or wait for the already-authorized write to commit. Completed prefix writes remain
committed; pending intent is reconciled on resume.

Every worker claim advances a persisted execution generation. Checkpoints, row
fingerprints, intent/difference entries, run state and source-window completion
are written only while that generation still owns the active run and target
version. Policy changes pause active runs atomically; stale workers cannot replace
a newer worker's report/cursor. A contended migration lease reschedules the same
run instead of dropping its queue work. Confirmed prefix writes survive lease
loss and are reconciled by the next generation. Unchanged People fields are
preserved even if a previously assigned member has left; only changed People
assignments require current active members.

## Storage, progress and limits

Migration 53 adds Workspace settings, opt-in database targets and unique row
bindings/baselines. Baseline fingerprints are private server data protected by the same
database-edit checks and must be included in
normal database backup/access controls. Tokens stay in the existing encrypted,
Workspace-bound connection store. Neither tokens, raw upstream errors nor email
values are copied into reports; reports contain IDs, changed field IDs and reason
codes. A source email text column can still appear in its protected destination
as ordinary imported content. The sync baseline stores canonical field hashes, not plaintext values; these hashes are comparison state and are not public or anonymous data.

Initial capture reads known bindings in batches of 50. Later queries use fixed
`last_edited_time` windows with a 60-second overlap, 100 rows per page and durable
cursors. Each job processes one batch; it does not load all rows or ZIP contents
into browser memory. Replays recover row writes before advancing. Conflicts retain
the last complete window so they can be revisited without a second source edit.

The adapter classifies bounded provider error envelopes without retaining raw
bodies. `public_api_request_blocked` (and an unclassifiable 429) persists a
restriction and issues no retry. Automatic/manual resume and ordinary Enable do
not clear it. Only **Revalidate access** allows one administrator identity probe;
it still honors shared deadlines, and clears a restriction only after the same
verified external identity is readable. Registering/replacing an alias does not
clear a saved restriction.

Private credential fingerprints also carry restriction state, so ordinary token
replacement/alias registration cannot probe the same blocked credential. Legacy
connections without saved identities have an explicit one-probe recovery path,
including person/PAT reads, without inventing a bot/workspace identity. Concurrent
alias revalidations share a leased reservation; a generation/CAS check prevents
an old successful probe from clearing a more recent restriction. If an unknown
credential discovers an already restricted bot, its first probe records that
identity without clearing the unreserved bot restriction; revalidate again to
verify that bot explicitly. Connection rotation checks ownership before any
probe, then updates the owned secret and identity together in one transaction.

All server migration/source reads, registration tests and sync requests share
PostgreSQL rate budgets keyed by verified external bot, external workspace and
read/query endpoint category. A conservative installation-wide 350ms spacing also
covers unknown identities and aliases before identity discovery, below 180/min
without assuming a plan. This modest installation cap intentionally trades peak
throughput for predictable first-company trials. Short slot waits are bounded
(about 1.5s, no open rate transaction); longer waits, 429/529 and retryable 5xx
responses persist the deadline, checkpoint the run and schedule a delayed job,
releasing the migration lease. Provider retries are bounded per saved run attempt.
CLI enrichment/delta reads using the shared adapter keep their interface and bounded read-only retry
behavior, while blocked responses never retry. Collection `request_status.type =
incomplete` stops the run even when has_more is false. **Automatic splitting of the
10,000-result query ceiling and adaptive higher-plan throughput remain follow-ups.** A large incomplete window is
reported and held rather than accepted as a complete inventory. Notion search is
not used as an inventory.

One-time enrichment also checkpoints and queues provider waits. Capture stores
completed source pages and resumes at the saved cursor, safely replaying a partial
page with the same IDs. Cursor markers and page progress commit atomically. This
avoids repeatedly restarting a large capture when other targets share its budget.
Temporary failures use bounded retry bursts with exponential backoff and a longer
cooldown after exhaustion, then automatically resume the same saved run. Blocked
and denied access stop automatic work and need explicit review; they never use
that recovery path. Explicit resume also resets the attempt count while preserving
provider deadlines. Stopped/busy targets rotate out of scheduler
pages so more than 50 unavailable targets cannot starve a healthy database.

Records have no automatic expiry. Workspace migration storage can inspect and
explicitly delete completed reports. Deleting the currently referenced completed
report detaches that reference while preserving live baselines. **Remove sync
setup** deletes its correspondence/baselines, pauses queued work and preserves
imported content and old reports. Removing the setup is required before choosing
a different source/connection or rebuilding the baseline. Source deletion never
causes destination deletion in this increment.
Workspace admins can page through saved setups, explicitly inspect row counts and
entry-data size, and remove orphaned baselines after a database is deleted. This
management permission stops sync and removes server correspondence only; it does
not grant database editing or access to source content. If a worker is busy,
removal first stops its policy, then asks the administrator to retry after the
current operation has ended.

## Validation and remaining acceptance

Portable PostgreSQL tests cover adoption, dry-run, manual sync with automatic off,
scheduler coalescing, master pause, bounds/admin checks, local conflicts and repair,
source failure/restart, incomplete queries, connection/ACL revocation, lost write
acknowledgements, initial-capture replay and record/setup deletion. Shared pure
tests cover field-level reconciliation and policy precedence. The existing bulk
CLI command/checkpoint/report contracts remain unchanged and have regression tests.

After review and a coordinated staging deployment, use the retained synthetic
Notion demo and destination to change one source field, observe a scheduled update,
change another through manual sync, compare both pages and independently read back
the same destination IDs. Check a local conflict, offline/restart, lost/revoked
access, repeated calls and an auto-off/manual-on cycle. This new increment has
**not yet been accepted against live Notion or deployed**; previous Connector
acceptance proves initial enrichment only.

## Next independent increments

- Stream/durably queue explicit source roots; adopt page/record/database IDs with
  evidence; retain the CLI checkpoint contract and common report schema.
- Add existing body synchronization with reviewed baseline capture and CRDT
  conflict checks; then deterministic new rows, normal/child pages and streamed
  attachment copies from refreshed Notion temporary URLs.
- Add Page/DB inheritance and individual overrides with effective-policy display;
  skip body/file reads for disabled subtrees and catch up on re-enable.
- Split incomplete query windows without dropping equal-timestamp boundaries;
  tune shared budget throughput only with verified plan/rate evidence.
- Reuse existing parent-repair preview/apply and same-Space move for a uniquely
  proved late parent, preserving IDs/body/files/views/links and rechecking ACL,
  cycles, node types, boundaries and human moves. Never auto-delete destinations.
- Accept a live synthetic before/after demo for periodic and page-top manual
  updates only after the corresponding increments are deployed.

References: [request limits](https://developers.notion.com/reference/request-limits),
[query filters](https://developers.notion.com/reference/filter-data-source-entries),
[large data sources](https://developers.notion.com/guides/data-apis/query-large-data-sources),
[search limits](https://developers.notion.com/reference/search-optimizations-and-limitations),
[webhooks](https://developers.notion.com/reference/webhooks). Local staging does not
expose a public webhook endpoint as part of this change.
