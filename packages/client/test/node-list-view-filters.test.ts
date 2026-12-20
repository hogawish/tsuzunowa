import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { buildNodeFiltersQuery } from '../src/lib/nodes';

// A view's filters reach SQL so that its page limit can go with them, and
// that makes SQL answerable for the same rows the view would pick. Not
// merely a superset: a row SQL returns that the view then discards has
// still spent one of the hundred, so the rows behind it are never asked
// for. These cases pin the places where the two could drift apart.

type Filter = Parameters<typeof buildNodeFiltersQuery>[0][number];

const schema = `
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY NOT NULL,
    type TEXT NOT NULL GENERATED ALWAYS AS (json_extract(attributes, '$.type')) STORED,
    attributes TEXT NOT NULL);
`;

const build = (records: { id: string; status?: string | null }[]) => {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const insert = db.prepare('INSERT INTO nodes (id, attributes) VALUES (?, ?)');
  for (const record of records) {
    insert.run(
      record.id,
      JSON.stringify({
        type: 'record',
        databaseId: 'db1',
        ...(record.status === undefined ? {} : { status: record.status }),
      })
    );
  }
  return db;
};

const idsFor = (
  records: { id: string; status?: string | null }[],
  filters: Filter[],
  limit?: number
) => {
  const db = build(records);
  const where = buildNodeFiltersQuery(filters);
  const suffix = limit === undefined ? '' : ` LIMIT ${limit}`;
  const rows = db
    .prepare(
      `SELECT id FROM nodes n WHERE 1=1 ${where} ORDER BY id ASC${suffix}`
    )
    .all() as { id: string }[];
  db.close();
  return rows.map((row) => row.id);
};

const SOME = [
  { id: 'r1', status: 'done' },
  { id: 'r2', status: 'open' },
  { id: 'r3' },
  { id: 'r4', status: '' },
];

describe('asking what a field is not', () => {
  it('leaves out the rows that have no value, as the view does', () => {
    // The view compares the missing value with 'done', gets neither true nor
    // false, and negating that is still neither: the row is not shown. SQL
    // drops it for the same reason. Teaching SQL to keep it would not show
    // it -- it would only spend the limit on it.
    expect(
      idsFor(SOME, [
        { field: ['status'], operator: 'not_eq', value: 'done' },
      ] as Filter[])
    ).toEqual(['r2', 'r4']);
  });

  it('does not let unshowable rows use up the page', () => {
    // A hundred and ten rows with nothing in the field, then one with a
    // value. If SQL returned the empty ones, the hundred would be gone
    // before reaching the only row the view can show.
    const many = [
      ...Array.from({ length: 110 }, (_, index) => ({
        id: `r${String(index).padStart(4, '0')}`,
      })),
      { id: 'r0110', status: 'open' },
    ];

    expect(
      idsFor(
        many,
        [{ field: ['status'], operator: 'not_eq', value: 'done' }] as Filter[],
        100
      )
    ).toEqual(['r0110']);
  });

  it('still matches a plain equality', () => {
    expect(
      idsFor(SOME, [
        { field: ['status'], operator: 'eq', value: 'done' },
      ] as Filter[])
    ).toEqual(['r1']);
  });
});

describe('a field name that tries to be SQL', () => {
  // A record's field id arrives by sync, so it is data. Spliced into the
  // statement it would end the JSON path literal and leave the rest to be
  // read as SQL. What matters is that the statement never becomes true for
  // every row -- failing outright is acceptable, answering with the whole
  // table is not.
  const hostile = "x' OR 1=1 --";

  it('cannot turn a filter into one that matches everything', () => {
    let outcome: string[] | 'rejected';
    try {
      outcome = idsFor(SOME, [
        { field: ['fields', hostile, 'value'], operator: 'eq', value: 'a' },
      ] as Filter[]);
    } catch {
      outcome = 'rejected';
    }

    expect(outcome).not.toEqual(SOME.map((record) => record.id));
    if (outcome !== 'rejected') expect(outcome).toEqual([]);
  });

  it('puts the name inside a quoted value, not into the statement', () => {
    const where = buildNodeFiltersQuery([
      { field: ['fields', hostile, 'value'], operator: 'eq', value: 'a' },
    ] as Filter[]);

    expect(where).toContain("''");
    expect(where).not.toContain("$.fields.x' OR");
  });
});
