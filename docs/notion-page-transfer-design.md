# Manual Notion page comparison and transfer

This design implements the Human request of 2026-12-23: view both pages, select
corresponding content and explicitly Pull or Push. It does not automatically
merge, distribute edits, discover relations in external text, or copy ACLs.

## Correspondence and comparison

The Notion page is selected from existing `notion.id`/strict `notion.url`
metadata candidates or a user-entered canonical Notion URL/ID. Metadata is not
authorization. The operator explicitly links the destination page to that
source and explicitly pairs text slots. Nothing scans Notion text for Tsuzunowa
IDs or links to form bindings. No correspondence marker is written to Notion.

Both pages have a readable full outline, including unsupported objects in their
original positions, and supported text slots with context paths. The initial
editable scope is paragraphs, headings, list text and Container/quote text.
Structure and presentation differences, including older flattened Callouts,
are displayed separately from content conflicts. Unsupported media, databases,
views, child references and local decoration remain intact.

Per-pair status is `unbased`, `same`, `local-change`, `notion-change`, `conflict`
or `unavailable`, using the last explicitly accepted values on both sides.
An unchanged baseline whose two sides differ stays `accepted-difference`;
`same` means the current comparable content actually agrees.
Unpaired content remains visible. Compare and accepting an initial baseline
write auxiliary comparison state only, never either page's content. A user may
choose either direction and may enter replacement text. Custom text is shown
in the next preview; it does not merge itself. Applying one side is followed
by another comparison so the other side can be accepted independently.

## Safe local operations

Existing text slots update only their inline content. Local block IDs,
parents, ordering, unrelated content, decoration and node permissions remain.
Pull uses the current CRDT state and `persistDocumentUpdate` with an expected
revision, in the same transaction as final ACL/binding checks and its journal
entry. Pending local edits disable Apply in the client; their queue is never
cleared. Other clients' later edits still use normal CRDT behavior, without a
new automatic conflict resolver.

An explicit append operation copies a supported leaf or wholly supported
bounded subtree to the page end. The existing Callout/Container conversion is
reused. Unsupported descendants prevent subtree copying, not viewing or
transferring another supported slot. There is no automatic structural replace,
delete, archive, move, database-property or view mutation.

## Write authority

Existing registered read-only connections are used for comparison and Pull.
Push requires a separate, explicit, page-bound approval with the operator's
own write-capable Notion token, similarly to the existing one-time
`page.share/transfer-notion` route. The UI identifies the Notion source page
and workspace before the operator confirms write authority. This does not
upgrade the selected shared read connection.

The token is not returned, logged or stored in client/query caches. The server
encrypts the short-lived approval with the existing configured migration key;
it is actor/destination/source/binding-generation/credential-identity bound,
expires after 15 minutes and is erased on completion or uncertain outcome.
Official identity and source-page reads must agree with the selected source
workspace. Missing verifiable identity, revoked access or absent provider
capabilities stop Push. A read probe cannot prove update/insert capability;
the operator explicitly attests it and the provider enforces it on write.

## Preview, apply and provider limits

Preview stores both IDs, revisions, semantic values, full snapshot fingerprints,
selected operations and conversion differences. Apply retrieves both sides
again; changed snapshots or a changed actor, ACL, connection, source or approval
invalidate the preview. The local write uses revision CAS. Each Notion request
rechecks the page-bound authority and existing rate/blocked controls.

For an existing Notion text slot, the adapter targets its verified block ID and
only its `rich_text` field. The existing child IDs, fields and attachments are
untouched. The public block PATCH API documents field replacement, not a page
generation CAS. The UI explicitly acknowledges that an external edit can race
the final read and write; this design does not claim atomic cross-tool edits.
Pre-write snapshots and post-write readback are kept for inspection.

The Markdown `update_content` API offers unique old-string matching, but its
parser can change content, partial matches can produce warnings, and it does
not establish the target block ID contract needed here. It is not used as a
whole-page replacement. A future narrowly verified implementation may use it
without changing this UI's explicit-operation model.

Each operation has a durable intent, expected before/after values, target IDs,
generation and checkpoint. Mutating Notion requests are not blindly retried.
A lost acknowledgement triggers readback: a confirmed desired result is
adopted; an uncertain append or different content is held for human inspection.
The same apply ID cannot create another append. Partial completion stays visible.
Rate waits persist and release worker/transaction locks; connection blocking
continues to require explicit revalidation through existing controls.

## API and ownership

The fixed TypeScript UI contract is `NotionPageTransferApi` in core. Routes are
under `/v1/workspaces/:workspaceId/notion-page-transfers/:pageId`:

| Method/action | Effect |
| --- | --- |
| GET state | Current ACL-aware binding and canonical source candidates |
| POST link | Explicit correspondence; auxiliary state only |
| POST compare | Fresh page snapshots and pair states; no page writes |
| POST pair / baseline | Explicit correspondence / comparison baseline only |
| POST push-approval | Separate scoped write approval; no content write |
| POST preview | Validate selections/custom text and show exact before/after |
| POST apply | Confirm the preview and start its checkpointed operation |
| GET operations/:id | Current result and differences |
| POST reconcile | Inspect an uncertain outcome without blindly repeating writes |

Core/server/client, provider adapters and
`packages/ui/src/lib/notion-page-transfer.ts` are owned by the integration
worker. Sol owns `pages/notion-page-*.tsx`, the page-settings menu and component
tests. The dialog accepts the core adapter as props and is keyed by account,
workspace, user and page. The integration worker collects the UI branch into
one independent PR. Existing deployments and real Notion connections are outside
this implementation's synthetic acceptance.

## Acceptance and provenance

Use fake provider responses and isolated storage for ordinary text, headings,
lists, nested Containers, unsupported objects, safe links, manual text,
unbased/conflict states, both directions and explicit additions. Cover stale
preview, unsent edits, current ACL/revocation, shared-page boundaries, source
identity mismatch, wrong parent/block, rate waits, blocked provider, ACK loss,
duplicate apply and partial completion. Verify local IDs/content/attachments and
remote IDs/untouched fields independently after apply and replay.

This implementation uses existing CRDT/editor and Notion conversion primitives.
It adds no assets or dependencies. Product review separately assesses relevant
patent claims; the boundary here deliberately excludes external-link/ID
discovery, automatic relation-property creation, automatic change delivery,
cross-page sync blocks and new ACL propagation.

Official endpoint references: [block updates](https://developers.notion.com/reference/update-a-block),
[appending children](https://developers.notion.com/reference/patch-block-children),
[Markdown updates](https://developers.notion.com/reference/update-page-markdown).
