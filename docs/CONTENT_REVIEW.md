# Content review and workspace publication (local trial)

Use **Review & publish** on an editable page or database record:

1. Keep the draft in a production Space whose collaborators may see work in progress.
2. Select a separate publication Space in the same workspace and submit the saved
   server version. Wait for draft sync first, then inspect the frozen preview.
3. A production Space admin approves that version or requests changes with a comment.
4. An editor with edit access to the publication Space publishes the approved version.

Publication creates a new read-only page or record from the approved snapshot,
in one transaction with its document and the review transition. Later draft edits
do not change that snapshot or an existing publication. A repeat publish request
returns the existing publication. A changes-requested version needs a new submission.
Workspace owners may review their own submission; the actual actors remain recorded.

For a record, this first version creates a version-specific database in the target
Space so its approved field names/options remain fixed too. It is intentionally a
small prototype, not an optimized multi-record publishing system. Old publication
versions remain available; replacement, withdrawal and retention controls are later work.

## Supported scope

Text/rich-text blocks and basic text, number, date, boolean, email, phone, URL,
select and multi-select fields. File attachments, embedded pages/databases, mentions,
relations, user references and calculated metadata fields are rejected explicitly.
They are never silently omitted or copied as references to private source data.

Draft visibility continues to follow normal production Space/page permissions.
Publishing does not revoke a reader's existing explicit draft access, grant new
readers to the destination, or publish to the internet. Choose production and
publication collaborators accordingly.

Published content rejects ordinary node/document edits, including the shared-page
document update path. The publication Space's existing read permissions apply.
The workflow requires an online server and is not an offline approval queue.

This branch adds a server migration and must be integrated and migration-tested
with other unreleased branches before deployment. It has not been merged or released.
