# Manual Notion page comparison and transfer

The page menu opens two safe document previews. Headings, lists, text marks,
Containers, positions of images/files, child pages and databases remain visible.
Unsupported resources use labelled placeholders. No provider HTML is injected,
external media fetched, or signed file URL sent to the preview.

The user selects a source region on one side and a destination on the other,
chooses replace/before/after/end, reviews the change and explicitly applies it.
Supported leaf text can be edited to resolve a conflict before previewing.
The UI requires no persistent block pairing or individual baseline setup.
Copying does not remove the source. There is no automatic merge or delivery.

## Visual comparison

Both sides use the same renderer and ordered semantic outline. Adjacent changed
regions and insertions have visible markers. Structure/presentation differences
and unsupported content are shown separately from text differences.

The secondary similarity indicator uses NFC text with trailing line whitespace
removed. Bounded character diff computes twice the common character count over
both character counts. Two empty readable texts score 100%; this does not mean
their pages, files or database values are identical. Beyond 100,000 characters
or the bounded diff budget, the score is unavailable, not assumed identical.
The scope and omission warning remain visible. Similarity never decides
authorization, binding, target identity or whether a write is safe.

Page status compares current values with the explicitly labelled previous
comparison time. This is an observation, not approval or a synchronization
baseline. Equal readable text is labelled as text equality only; unchanged
different text stays `unchanged-difference`. One-side changes and changes on
both sides are distinct. A selected region copy does not advance this page
observation or approve unselected differences. Compare and linking only save
auxiliary review state, never page content.

## Source delegation and authority

Only an editor who is also a Workspace administrator can establish and use the
initial page connection. The binding is actor, local-page, source-page,
connection generation and verified external-Workspace scoped. Another editor or
administrator cannot reuse its cached reviews or approved source merely by
knowing the page or review ID. This initial restriction avoids expanding a
shared read bot's access into arbitrary page access for all Workspace editors.

Stored `notion.id` and strictly parsed `notion.url` are suggestions only.
The user explicitly approves the source page. No external content is searched
for Tsuzunowa IDs/links, no relation property is inferred, and no correspondence
marker is embedded in Notion. Source enumeration follows owned block children
only; child pages, databases and synced mirrors do not widen that scope.

Every access rechecks active account/device/membership, the current page tree,
chat policy, editing permission, binding actor/generation, enabled unchanged
connection and verified Notion Workspace. Metadata is never authorization.
Current ACL is rechecked under the same transaction as a local document write.

The existing saved read connection remains read-only for comparison and Pull.
Push requires a separately entered temporary write-capable token plus explicit
approval of the selected source. A read probe verifies the official bot identity,
external Workspace and source page, but cannot prove insert/update capability;
the user attests that authority and Notion enforces capability on the write.
Unverifiable Workspace identity (including such PAT responses) blocks Push.

The write token never enters client persistence, outbox, query caches, review
payloads, result objects or logs. Existing migration encryption protects its
15-minute server approval. It is cleared on completion, failure, unknown outcome,
revocation and expiry; a recurring sweep clears expired/revoked approvals even
without another UI visit. The saved read connection is not upgraded or rotated.

## Applying a reviewed region

If a token is rotated, a connection removed, or the previous approving actor
leaves, current page editing plus Workspace administrator authority can open
an empty explicit source-approval form. This does not disclose the old binding,
cached source contents or operation history. The selected source and connection
are verified again; successful reapproval changes actor/generation. An unresolved
old operation holds reapproval rather than silently abandoning or resending it.
If its source authority has expired, current page editing plus Workspace admin
authority can explicitly close it without checking the old source result. This
recovery exposes only an opaque blocking-operation ID and whether it can close,
not old source contents or history. It cannot close a running request or active
worker/source lease. The journal stays closed/unverified, records the closing
actor and retains hashes rather than old bodies; no request is sent or undone.
Source reapproval remains a separate explicit step after that decision.

For a multi-block Push, every selected block's current type and rich text are
checked against that step's original before-value immediately before its PATCH.
An unrelated change observed after an earlier PATCH cannot become consent to
overwrite a later selected block.

Replace requires compatible supported region/child structure. Only selected
inline content or Notion `rich_text` changes; native IDs, parent/order, unrelated
content, children and target block decoration remain. Structure differences
require an explicit insertion instead. Target decoration is preserved rather
than guessed. Safe copied subtrees preserve headings, lists and Containers.
Unsupported descendants, unsafe inline objects, invalid local paragraph nesting,
inserting into an incompatible list parent, and over-deep Notion insertion are
blocked with a visible reason rather than flattened or omitted.

Before/after insertion uses the verified current parent and sibling positions.
Local IDs and fractional indexes are generated once in the durable intent.
Notion uses the official `position` parameter with `2026-12-01`, at most 100
blocks and two nesting levels per request. Existing Notion blocks are never
deleted, moved or replaced as a whole page. Database/view/file/ACL mutation is
outside this first implementation.

Apply re-fetches both page snapshots and rejects a changed preview. Local
pending edits disable Apply without clearing the outbox. Local CRDT state is
checked against stored materialized content, and the revision CAS, CRDT delta
and step checkpoint commit in one transaction.

The public Notion block PATCH API has no documented page-generation CAS. The
UI acknowledges the external edit race between final read and write. ID-scoped
PATCH of selected fields and independent readback limit the change, but do not
make edits across two applications atomic. The Markdown endpoint is not used
for wholesale replacement or speculative block reconstruction.

## Journal, failures and privacy

Operation intent, native target IDs, before/after values, generations and step
checkpoints are durable before a write. All worker updates are generation/lease
fenced. Shared provider rate/blocked budgets also apply to writes. Mutating
HTTP requests have no automatic retry; a known 429 is deferred without holding
a transaction/worker lease. Automatic scanning resumes pending work and respects
credential expiry, current authority and changed snapshots.

An unknown PATCH result can be reconciled by observing the desired value.
An append whose acknowledgement is lost stays unknown; existing IDs or a
matching-looking block are not heuristically adopted. The same preview always
returns its original operation and cannot append again. Re-entry lists recent
operations for the same actor/page even if the first Apply response was lost.

After inspecting both pages, the user may explicitly close an unresolved
operation. Its unconfirmed steps and partial result remain unconfirmed in the
journal; closing neither resends nor rolls back anything. Further decisions
require a fresh comparison and preview. Auxiliary history contains private page
content and stays subject to the binding and current ACL; it is not a public
report or generic worker error payload.

## API and integration

Full comparison snapshots expire after 15 minutes and recurring cleanup removes
them. At most eight snapshots per binding/actor are retained, each bounded to
8 MiB. Unresolved journals retain the selected intent needed for readback;
completed/closed/stopped journals reduce text and full local bodies to hashes,
IDs and counts. Closing an unknown result does not turn it into a confirmed one.

The online client adapter sends typed actions to
`POST /v1/workspaces/:workspaceId/notion-pages/:pageId`:

| Action       | Effect                                                                |
| ------------ | --------------------------------------------------------------------- |
| state        | Current actor/page binding, candidates and recent operation summaries |
| link         | Explicit source delegation without page writes                        |
| compare      | Fresh structured visual previews and bounded differences              |
| approve-push | Separate short-lived write authority without content mutation         |
| preview      | Validate visible source/destination/placement and show before/after   |
| apply        | Confirm the preview and start its durable operation                   |
| operation    | Read an actor/page-scoped result                                      |
| reconcile    | Inspect the result; optionally close it after explicit human review   |

Core/server/client, migration adapters and the UI API factory are integrated
with the dedicated page comparison UI. Tests use isolated synthetic SQL/CRDT
state and a fake provider. No real credentials, Notion content, staging or
production deployment is part of this acceptance.

The implementation reuses existing CRDT/editor/Notion primitives and the
existing BSD-3-Clause-licensed `diff` dependency. It introduces no external assets,
UI copying, external-link relation discovery, automatic change delivery,
cross-page synchronization blocks or copied ACL rules. Product review separately
assesses applicable patent claims; this document is an implementation boundary,
not a legal clearance claim.

Official references: [block updates](https://developers.notion.com/reference/update-a-block),
[child insertion](https://developers.notion.com/reference/patch-block-children),
[Markdown updates](https://developers.notion.com/reference/update-page-markdown).
