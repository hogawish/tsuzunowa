# Find by source URL

Use **Find by source URL** beside the Workspace's Spaces search, or on Browse,
to paste a Notion page, database or row URL. This searches saved origins in the
current Workspace. It does not contact Notion or require a Notion connection.
All accessible copies are returned, with up to 25 results per batch.

Accepted HTTPS URLs include `notion.so`, `www.notion.so`,
`app.notion.com/p/` and a single tenant under `notion.site`, with a terminal
32-character or hyphenated UUID. A title may precede the UUID. An explicit `p`
parameter selects a row; a view ID or fragment never selects the source.
Credentials, explicit ports, unrelated hosts and malformed paths are rejected.
Query parameters and fragments are removed before the browser sends a search.

## Origin evidence

- Existing bulk imports retain their `notion.id` / `notion.url` metadata.
- New browser ZIP imports save canonical metadata only for Page, Database and
  Record filenames containing a real Notion ID. Synthetic CSV rows, inline
  database paths and wrapper nodes receive no guessed identity.
- Older browser ZIP databases and rows can be found through confirmed
  `zip-binding` entries belonging to a ZIP run in the same Workspace, only while
  the destination database/row still belongs to that run's database. A mapping
  that contradicts another confirmed source ID, the destination's metadata or
  its current parent is held out of results. Metadata and logs for the same
  destination yield one result.

An old page without metadata, or a ZIP without source IDs or retained binding
logs, cannot be found by URL. This feature does not repair or backfill metadata.
Origins identify candidates; they grant no access.

## Read boundary and indexes

Candidate lookup and current account, Workspace membership, root/parent,
individual/group Page share and chat-policy checks run in one read-only,
repeatable-read transaction with a two-second statement timeout. No content is
read for search. Shared results use the existing read-only Page/Database views;
record links open the existing read-export dialog only after an authorized
database snapshot contains that record. Opening rechecks access independently.
Revocation after a search is enforced on the next read; the result list is not
a capability or an offline content cache.

Metadata lookup uses migration 00052's partial JSONB GIN index. Migration 00056
adds source-first and destination-first partial indexes on confirmed ZIP
bindings: the old run-first indexes cannot serve a Workspace-wide source lookup
or conflict check efficiently. The migration changes indexes only, not CRDT
attributes, logs or permissions. Index creation follows the existing transactional
migration convention and can block writes to migration entries during creation;
allow a maintenance window for a large retained log. Synthetic PostgreSQL
EXPLAIN coverage uses 12,000 unrelated nodes and bindings; this is not a
production-scale latency guarantee.

The first provider is Notion. Further providers should supply their own strict
local identity parser and saved-origin lookup without adding URL fetching.
