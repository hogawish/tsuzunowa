import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { nodesTypeDatabaseIdIndex } from '../src/databases/workspace/migrations/00024-index-nodes-by-type';
import { buildNodeFiltersQuery, buildNodeSortsQuery } from '../src/lib/nodes';
import { activityNodesSql } from '../src/lib/record-activity';

// The index only earns its keep if the planner actually reaches for it, and
// that depends on three things staying in step: the expression the filter
// builder writes, the expression the index stores, and SQLite being able to
// see through the derived activity table. Each of those can be changed
// innocently, so the plan itself is what is asserted here.

const DATABASES = 50;
const RECORDS = 5_000;

// Mirrors the tables the derived activity table reads, as the workspace
// migrations create them.
const build = (withIndex: boolean) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY NOT NULL, type TEXT NOT NULL, parent_id TEXT,
      root_id TEXT NOT NULL, local_revision INTEGER NOT NULL,
      server_revision INTEGER NOT NULL, attributes TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT, created_by TEXT NOT NULL,
      updated_by TEXT, has_document INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX nodes_parent_id_type_index ON nodes (parent_id, type);
    CREATE TABLE documents (
      id TEXT PRIMARY KEY NOT NULL, local_revision INTEGER NOT NULL,
      server_revision INTEGER NOT NULL, content TEXT NOT NULL,
      created_at TEXT NOT NULL, created_by TEXT NOT NULL,
      updated_at TEXT, updated_by TEXT);
    CREATE TABLE record_activity (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL, updated_by TEXT NOT NULL);
  `);
  if (withIndex) db.exec(nodesTypeDatabaseIdIndex);

  const insert = db.prepare(
    `INSERT INTO nodes (id, type, parent_id, root_id, local_revision,
       server_revision, attributes, created_at, created_by)
     VALUES (?, ?, ?, 'root', 1, 1, ?, '2026-01-01T00:00:00.000Z', 'user')`
  );
  db.exec('BEGIN');
  insert.run('space', 'space', null, '{"type":"space"}');
  for (let i = 0; i < DATABASES; i++)
    insert.run('db' + i, 'database', 'space', '{"type":"database"}');
  for (let i = 0; i < RECORDS; i++) {
    const parent = 'db' + (i % DATABASES);
    insert.run('rc' + i, 'record', parent,
      '{"type":"record","databaseId":"' + parent + '"}');
  }
  db.exec('COMMIT');
  db.exec('ANALYZE');
  return db;
};

// The shape node-list.ts assembles around the filter and sort builders.
const nodeListSql = (filters: Parameters<typeof buildNodeFiltersQuery>[0],
                     sorts: Parameters<typeof buildNodeSortsQuery>[0] = []) => {
  const sort = buildNodeSortsQuery(sorts);
  return `SELECT * FROM ${activityNodesSql} n WHERE 1=1 ${buildNodeFiltersQuery(filters)}` +
    (sort ? ` ORDER BY ${sort}` : '');
};

const planOf = (db: DatabaseSync, sql: string) =>
  (db.prepare('EXPLAIN QUERY PLAN ' + sql).all() as { detail: string }[])
    .map((row) => row.detail)
    .join(' | ');

describe('reading nodes by what they are', () => {
  it('stores the expression the filter builder writes', () => {
    const written = buildNodeFiltersQuery([
      { field: ['databaseId'], operator: 'eq', value: 'db1' },
    ] as never);
    // The index drops the table alias the query carries; nothing else may differ.
    expect(written).toContain("json_extract(n.attributes, '$.databaseId')");
    expect(nodesTypeDatabaseIdIndex).toContain(
      "json_extract(attributes, '$.databaseId')"
    );
  });

  it('seeks a database\'s records instead of walking every node', () => {
    const sql = nodeListSql(
      [
        { field: ['type'], operator: 'eq', value: 'record' },
        { field: ['databaseId'], operator: 'eq', value: 'db7' },
      ] as never,
      [{ field: ['id'], direction: 'asc', nulls: 'first' }] as never
    );
    const without = build(false);
    expect(planOf(without, sql)).not.toContain('nodes_type_database_id_index');
    without.close();

    const withIt = build(true);
    expect(planOf(withIt, sql)).toContain(
      'SEARCH raw USING INDEX nodes_type_database_id_index'
    );
    expect(withIt.prepare(sql).all()).toHaveLength(RECORDS / DATABASES);
    withIt.close();
  });

  it('seeks one kind of node, which the sidebar asks for a type at a time', () => {
    const sql = nodeListSql([
      { field: ['type'], operator: 'eq', value: 'database' },
    ] as never);
    const db = build(true);
    expect(planOf(db, sql)).toContain(
      'SEARCH raw USING INDEX nodes_type_database_id_index'
    );
    expect(db.prepare(sql).all()).toHaveLength(DATABASES);
    db.close();
  });
});
