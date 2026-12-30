# Online search

## Names

A search looks at the names of pages, databases and database rows before it looks at body text. A name that equals the query comes first, then one that starts with it, then one that contains it, with the latest edit first within each. A result found by its name is not repeated among the body matches.

Names have no index. One scan over the nodes of the Workspace compares them, so a single character is enough. On 155,000 synthetic nodes (55,000 pages, 100,000 rows) the scan took about 0.2 seconds. The Spaces and shared pages a person can open narrow the scan, and the same live check that guards a body decides each candidate before it can reach a result or a cursor. Requests that do not set `databases` get pages and rows only, because older apps cannot read a database result.

## Body index

Body search on PostgreSQL uses a GIN index of distinct adjacent pairs and triples of Unicode code points from reachable body text blocks. The server checks the current Workspace and node permissions and verifies the literal substring in the current body before returning a title, snippet, or cursor.

A document edit or deletion records pending search work in the same PostgreSQL transaction. The existing job worker refreshes the latest committed body for each pending document in bounded batches. It normally starts a batch within a few seconds, and heavier load or a worker outage can increase that delay. Removed text and revoked access stop matching as soon as a new search reads the change. Fresh text can take until a later batch to appear. Open-document synchronization and auto-save use the committed body and its CRDT updates.

Search uses a UTF-8 database in the `public` schema. The versioned Docker database uses PostgreSQL 17 and its built-in `pg_c_utf8` collation for Unicode case folding. Older versions use the built-in `C` collation for ASCII case folding. The same literal matching works for Japanese text. Deployments with a different schema or encoding continue to serve ordinary reads with online search unavailable. The index requires no additional PostgreSQL extension. Queries accept up to 120 UTF-16 code units after trimming. One code point searches names only. Two code points use pairs. Longer terms use triples. Punctuation and whitespace inside a block are searchable. Search matches literal substrings within one block. Bodies whose serialized JSON exceeds 256 KiB are outside the index.

The HTTP shape stays the same. Treat the returned cursor as opaque. It is tied to the Workspace, device, authenticated user, and normalized query. Restart a search after deployment if a cursor from the previous server returns 400, or after a device token rotation. Every page reevaluates permissions.

## Prepare an existing database

Migration `00038_create_body_search_projection` adds the pending queue, installs the change trigger, and replaces the previous synchronous expression index. The job worker automatically indexes the existing documents in primary-key order, resumes from the last committed batch after restart, and processes edits that arrived during the scan. Search returns HTTP 503 during the initial build. Editing, synchronization, and direct page reads remain available during the build.

The migration needs a brief write lock on `documents`. Use a deployment window for busy systems. Startup logs report a migration failure if that lock cannot be obtained. PostgreSQL rolls the migration transaction back, so the previous schema remains intact.

Use the following read-only check to see whether the job worker is still scanning or has pending work:

```sql
SELECT backfill_after, backfill_through, backfill_drain_before,
  (SELECT queued_at FROM public.body_search_pending ORDER BY queued_at, id LIMIT 1)
    AS oldest_pending
FROM public.body_search_state;
```

A non-null `backfill_through` means the initial scan is still in progress. After the scan, search waits until queued work from before `backfill_drain_before` has drained.

If you deliberately revert to schema 37, that version uses the earlier index. Restore it after the schema rollback from a maintenance session outside a transaction:

```sql
CREATE INDEX CONCURRENTLY documents_body_search_idx ON public.documents USING gin
  ((public.tsuzunowa_body_search_keys(workspace_id, id, content) COLLATE "C"))
  WHERE octet_length(content::text) <= 262144;
```

If that build leaves an invalid index, wait for the build session to exit, then remove the invalid index using `DROP INDEX CONCURRENTLY IF EXISTS public.documents_body_search_idx` outside a transaction before retrying.

## Index choice

| Approach                                                 | English substring                                                                  | Unsegmented CJK substring                            | Two characters                                                                    |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| B-tree on plain text or a lexical index                  | B-tree covers prefixes. PostgreSQL text search covers tokens and can stem English. | Lexical search needs a suitable segmenter.           | A B-tree prefix lookup can match at the beginning.                                |
| B-tree postings keyed by Workspace, n-gram, and document | Works with explicit adjacent grams plus a substring check.                         | Works without a segmenter.                           | Requires explicit bigram postings, including added rows and maintenance on edits. |
| `pg_trgm` GIN/GiST                                       | Effective when a literal pattern yields extractable trigrams.                      | Depends on the pattern and locale's word characters. | An unanchored two-character pattern has no extractable trigram.                   |
| GIN on generated pair and triple arrays                  | Literal substring check after the lookup.                                          | Uses code points and needs no segmenter.             | Indexed via pairs, including punctuation.                                         |

Run the scale test against the disposable test databases from the ordinary server test harness, by itself, with `BODY_SEARCH_BENCH_REPORT` set to an output file. It loads 80,000 bodies and measures a concurrent build and the actual search query with `EXPLAIN (ANALYZE, BUFFERS)`. Selective tests include both accessible and inaccessible hits. The server caps individual search statements at two seconds, so broad queries can return HTTP 503.
