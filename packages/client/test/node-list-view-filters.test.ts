import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { buildNodeFiltersQuery } from '../src/lib/nodes';

// A view's filters only reach SQL so that the page limit can go with them.
// That makes the SQL answerable for the same rows the view would pick: if it
// finds fewer, the missing ones are not late, they are gone, because the
// limit was already spent. These cases name the rows by hand.

type Filter = Parameters<typeof buildNodeFiltersQuery>[0][number];

const RECORDS: { id: string; name: string; status?: string }[] = [
  { id: 'r1', name: 'Cafe bill', status: 'done' },
  { id: 'r2', name: 'CAFE opening', status: 'open' },
  { id: 'r3', name: 'cafe hours', status: 'done' },
  { id: 'r4', name: '喫茶の記録', status: 'open' },
  { id: 'r5', name: 'Tea bill' },
  { id: 'r6', name: 'Another cafe', status: 'done' },
];

const build = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL GENERATED ALWAYS AS (json_extract(attributes, '$.type')) STORED,
      attributes TEXT NOT NULL);
  `);
  const insert = db.prepare('INSERT INTO nodes (id, attributes) VALUES (?, ?)');
  for (const record of RECORDS) {
    insert.run(
      record.id,
      JSON.stringify({
        type: 'record',
        databaseId: 'db1',
        name: record.name,
        ...(record.status === undefined ? {} : { status: record.status }),
      })
    );
  }
  return db;
};

const idsFor = (filters: Filter[]) => {
  const db = build();
  const where = buildNodeFiltersQuery(filters);
  const rows = db
    .prepare(`SELECT id FROM nodes n WHERE 1=1 ${where} ORDER BY id ASC`)
    .all() as { id: string }[];
  db.close();
  return rows.map((row) => row.id);
};

describe('what a view asks SQL for', () => {
  it('matches a contains filter without regard to case', () => {
    expect(
      idsFor([
        { field: ['type'], operator: 'eq', value: 'record' },
        { field: ['name'], operator: 'ilike', value: '%cafe%' },
      ] as Filter[])
    ).toEqual(['r1', 'r2', 'r3', 'r6']);
  });

  it('keeps rows that have no value when asked what a field is not', () => {
    // r5 has no status at all. It is not 'done', so the view shows it, and
    // SQL has to agree or the row disappears once the limit is applied.
    expect(
      idsFor([
        { field: ['type'], operator: 'eq', value: 'record' },
        { field: ['status'], operator: 'not_eq', value: 'done' },
      ] as Filter[])
    ).toEqual(['r2', 'r4', 'r5']);
  });

  it('still matches a plain equality', () => {
    expect(
      idsFor([
        { field: ['status'], operator: 'eq', value: 'done' },
      ] as Filter[])
    ).toEqual(['r1', 'r3', 'r6']);
  });
});
