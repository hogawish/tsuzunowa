import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { nodesTypeDatabaseIdIndex } from '../src/databases/workspace/migrations/00024-index-nodes-by-type';
import { buildNodeFiltersQuery, buildNodeSortsQuery } from '../src/lib/nodes';
import { activityNodesSql } from '../src/lib/record-activity';

// The index only earns its keep if the planner reaches for it, and that
// depends on three things staying in step: the expression the filter builder
// writes, the expression the index stores, and SQLite seeing through the
// derived activity table. Each can be changed innocently, so the plan itself
// is asserted, and so is the far more important invariant that the index
// changes which rows are found: it must not.
//
// Gathered statistics change the planner's mind about some of these queries,
// so each case says whether it ran ANALYZE. Nothing in the application does,
// which is why the no-statistics case is the one held to a plan.

const DATABASES = 60;
const RECORDS = 6_000;

// Follows 00002-create-nodes-table.ts: type and parent_id are stored
// generated columns over attributes, not columns written directly.
const build = ({ index, analyze }: { index: boolean; analyze: boolean }) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL GENERATED ALWAYS AS (json_extract(attributes, '$.type')) STORED,
      parent_id TEXT GENERATED ALWAYS AS (json_extract(attributes, '$.parentId')) STORED,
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
  if (index) db.exec(nodesTypeDatabaseIdIndex);

  const insert = db.prepare(
    `INSERT INTO nodes (id, root_id, local_revision, server_revision,
       attributes, created_at, created_by)
     VALUES (?, 'root', 1, 1, ?, '2026-01-01T00:00:00.000Z', 'user')`
  );
  db.exec('BEGIN');
  insert.run('space', JSON.stringify({ type: 'space' }));
  insert.run('chat', JSON.stringify({ type: 'chat' }));
  insert.run('channel', JSON.stringify({ type: 'channel', parentId: 'space' }));
  for (let i = 0; i < DATABASES; i++)
    insert.run('db' + i, JSON.stringify({ type: 'database', parentId: 'space' }));
  for (let i = 0; i < RECORDS; i++) {
    const parent = 'db' + (i % DATABASES);
    insert.run('rc' + i,
      JSON.stringify({ type: 'record', parentId: parent, databaseId: parent }));
  }
  db.exec('COMMIT');
  if (analyze) db.exec('ANALYZE');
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
    .filter((detail) => / raw\b/.test(detail))
    .join(' | ');

// A failing plan is only useful with the version that produced it: the
// wording of a plan changes between SQLite releases.
const planReport = (db: DatabaseSync, sql: string) => {
  const version = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
  return `SQLite ${version}: ${planOf(db, sql)}`;
};

const idsOf = (db: DatabaseSync, sql: string) =>
  (db.prepare(sql).all() as { id: string }[]).map((row) => row.id);

// Written out from what the queries mean, not from the loop that fills the
// table: comparing an indexed read against an unindexed one would agree
// even if both were wrong.
const expected = {
  records: Array.from({ length: 100 }, (_, k) => 'rc' + (7 + k * 60)).sort(),
  databases: Array.from({ length: DATABASES }, (_, k) => 'db' + k).sort(),
  rootKinds: [
    'space',
    'chat',
    'channel',
    ...Array.from({ length: DATABASES }, (_, k) => 'db' + k),
  ].sort(),
};

const recordsOfDatabase = nodeListSql(
  [
    { field: ['type'], operator: 'eq', value: 'record' },
    { field: ['databaseId'], operator: 'eq', value: 'db7' },
  ] as never,
  [{ field: ['id'], direction: 'asc', nulls: 'first' }] as never
);
const oneKind = nodeListSql([
  { field: ['type'], operator: 'eq', value: 'database' },
] as never);
// What the sidebar asks for before it is ready.
const rootKinds = nodeListSql([
  {
    field: ['type'],
    operator: 'in',
    value: ['space', 'chat', 'database', 'channel'],
  },
] as never);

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

  it("seeks a database's records on both keys rather than on type alone", () => {
    const db = build({ index: true, analyze: false });
    const report = planReport(db, recordsOfDatabase);
    // Naming the index is not enough: a plan that only narrows by type names
    // it too. Both keys have to be driving the search.
    expect(report).toContain('SEARCH raw USING INDEX nodes_type_database_id_index');
    expect(report).toContain('type=?');
    expect(report).toContain('<expr>=?');
    db.close();
  });

  it('seeks one kind of node', () => {
    const db = build({ index: true, analyze: false });
    expect(planReport(db, oneKind)).toContain(
      'SEARCH raw USING INDEX nodes_type_database_id_index'
    );
    db.close();
  });

  it('seeks the kinds the sidebar needs, until statistics are gathered', () => {
    // An IN over type does reach the index, and that is how the application
    // runs: it never gathers statistics. Once ANALYZE has run the planner
    // prefers a scan, so no plan is demanded of that case — only that it
    // finds the same nodes.
    const fresh = build({ index: true, analyze: false });
    expect(planReport(fresh, rootKinds)).toContain(
      'SEARCH raw USING INDEX nodes_type_database_id_index'
    );
    fresh.close();
  });

  it('finds the nodes the query names, indexed or not', () => {
    const cases: [string, string[]][] = [
      [recordsOfDatabase, expected.records],
      [oneKind, expected.databases],
      [rootKinds, expected.rootKinds],
    ];
    for (const analyze of [false, true]) {
      for (const index of [false, true]) {
        const db = build({ index, analyze });
        for (const [sql, want] of cases) {
          const found = idsOf(db, sql);
          // Sorted where the query names no order; the records query does.
          expect(sql === recordsOfDatabase ? found : [...found].sort()).toEqual(
            sql === recordsOfDatabase ? [...want] : want
          );
        }
        db.close();
      }
    }
  });

  it('finds them in the same order, indexed or not', () => {
    const cases = [recordsOfDatabase, oneKind, rootKinds];
    for (const analyze of [false, true]) {
      const without = build({ index: false, analyze });
      const withIt = build({ index: true, analyze });
      for (const sql of cases) {
        const before = idsOf(without, sql);
        expect(before.length).toBeGreaterThan(0);
        // Sorted where the query names an order, as a set where it does not.
        const asSet = (ids: string[]) =>
          sql === recordsOfDatabase ? ids : [...ids].sort();
        expect(asSet(idsOf(withIt, sql))).toEqual(asSet(before));
      }
      without.close();
      withIt.close();
    }
  });
});
