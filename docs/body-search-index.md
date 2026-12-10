# Online body search index

Body search on PostgreSQL uses a GIN expression index. It stores distinct adjacent pairs and triples of Unicode code points from reachable body text blocks. The server checks the current Workspace and node permissions and verifies the literal substring again before returning a title, snippet, or cursor. Index matches alone cannot produce a result. Document edits and deletes update the index in the same database transaction as the document change.

Search uses a UTF-8 database in the `public` schema. The versioned Docker database uses PostgreSQL 17 and its built-in `pg_c_utf8` collation for Unicode case folding. Older versions use the built-in `C` collation for ASCII case folding. The same literal matching works for Japanese text. Deployments with a different schema or encoding continue to serve ordinary reads with online search unavailable. The index requires no additional PostgreSQL extension. Queries accept two or more Unicode code points, up to 120 UTF-16 code units after trimming. Two code points use pairs. Longer terms use triples. Punctuation and whitespace inside a block are searchable. Search matches literal substrings within one block. Bodies whose serialized JSON exceeds 256 KiB are outside the index.

The HTTP shape stays the same. Treat the returned cursor as opaque. It is tied to the Workspace, device, authenticated user, and normalized query. Restart a search after deployment if a cursor from the previous server returns 400, or after a device token rotation. Every page reevaluates permissions.

## Prepare an existing database

Migration `00037_create_body_search_functions` creates the SQL functions and builds the index when it can lock an empty documents table immediately. On populated databases the migration does not backfill or build the index. Search returns HTTP 503 until the index is valid. Run the following in a supported maintenance session after migration 37 has run. Use the database role that owns the documents table. Execute without a surrounding transaction or migration wrapper.

```sql
SET lock_timeout = '5s';
SET statement_timeout = '30min';

CREATE INDEX CONCURRENTLY documents_body_search_idx ON public.documents USING gin
  ((public.tsuzunowa_body_search_keys(workspace_id, id, content) COLLATE "C"))
  WHERE octet_length(content::text) <= 262144;

ANALYZE public.documents;
```

A concurrent build permits ordinary writes, but uses additional CPU, I/O and disk and can wait for other transactions. Schedule it for a suitable load window and adjust the timeouts to the database capacity. The valid-index check is:

```sql
SELECT indisready, indisvalid, indislive
FROM pg_catalog.pg_index
WHERE indexrelid = to_regclass('public.documents_body_search_idx')
  AND indrelid = 'public.documents'::regclass;
```

If the build fails and leaves an invalid index, wait for the build session to exit, then run `DROP INDEX CONCURRENTLY IF EXISTS public.documents_body_search_idx` outside a transaction and retry. A healthy index has all three flags true. Dropping the index retires search and leaves normal document reads and writes available.

## Index choice

| Approach                                                 | English substring                                                                  | Unsegmented CJK substring                            | Two characters                                                                    |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------- |
| B-tree on plain text or a lexical index                  | B-tree covers prefixes. PostgreSQL text search covers tokens and can stem English. | Lexical search needs a suitable segmenter.           | A B-tree prefix lookup can match at the beginning.                                |
| B-tree postings keyed by Workspace, n-gram, and document | Works with explicit adjacent grams plus a substring check.                         | Works without a segmenter.                           | Requires explicit bigram postings, including added rows and maintenance on edits. |
| `pg_trgm` GIN/GiST                                       | Effective when a literal pattern yields extractable trigrams.                      | Depends on the pattern and locale's word characters. | An unanchored two-character pattern has no extractable trigram.                   |
| GIN on generated pair and triple arrays                  | Literal substring check after the lookup.                                          | Uses code points and needs no segmenter.             | Indexed via pairs, including punctuation.                                         |

Run the scale test against the disposable test databases from the ordinary server test harness, by itself, with `BODY_SEARCH_BENCH_REPORT` set to an output file. It loads 80,000 bodies and measures a concurrent build and the actual search query with `EXPLAIN (ANALYZE, BUFFERS)`. Selective tests include both accessible and inaccessible hits. The server caps individual search statements at two seconds, so broad queries can return HTTP 503.
