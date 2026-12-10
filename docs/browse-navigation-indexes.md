# PostgreSQL indexes for on-demand navigation

Navigation uses the current parent in PostgreSQL. Two partial indexes keep
lookups inside the requested Workspace and parent. One serves Space and
page navigation. The other distinguishes database views from records under
the same database, so listing views can skip over the records. A saved view
with custom filters or sorting can still inspect matching rows in that
database.

New, empty databases get both indexes from migration
`00039_create_browse_navigation_indexes`. On an existing populated
installation, build them concurrently in the schema that contains
`nodes`, preferably before enabling on-demand browsing. Run each command
outside a transaction as the database role that owns the table.

```sql
SET lock_timeout = '5s';
SET statement_timeout = '30min';

CREATE INDEX CONCURRENTLY nodes_browse_children_idx
  ON nodes (workspace_id, parent_id, id)
  WHERE type IN ('space', 'page', 'folder', 'database');

CREATE INDEX CONCURRENTLY nodes_browse_records_views_idx
  ON nodes (workspace_id, parent_id, type, id)
  WHERE type IN ('record', 'database_view');

ANALYZE nodes;
```

A concurrent build uses additional disk and I/O and can wait for other
transactions. Verify both definitions and that PostgreSQL reports each
index as live, ready, and valid.

```sql
SELECT c.relname, i.indislive, i.indisready, i.indisvalid,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE i.indrelid = 'nodes'::regclass
  AND c.relname IN ('nodes_browse_children_idx', 'nodes_browse_records_views_idx');
```

If a failed build leaves an invalid index, wait for the build to exit and
drop the invalid index with `DROP INDEX CONCURRENTLY` outside a transaction
before retrying.
