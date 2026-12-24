import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { buildPageSearchQuery } from '../src/lib/page-search';

const build = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY NOT NULL,
      type TEXT NOT NULL GENERATED ALWAYS AS (json_extract(attributes, '$.type')) STORED,
      attributes TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT);
  `);
  const insert = db.prepare(
    'INSERT INTO nodes (id, attributes, created_at, updated_at) VALUES (?, ?, ?, ?)'
  );
  const add = (id: string, name: string, updatedAt: string, type = 'page') =>
    insert.run(id, JSON.stringify({ type, name }), '2026-01-01', updatedAt);
  add('old', 'Plan for spring', '2026-02-01');
  add('new', 'Plan for winter', '2026-12-01');
  add('inside', 'Our plan', '2026-12-20');
  add('percent', '100% done', '2026-03-01');
  add('japanese', '週次の定例会議', '2026-04-01');
  add('row', 'Plan in a table', '2026-12-21', 'record');
  return db;
};
const search = (searchQuery: string, exclude: string[] = [], limit = 5) => {
  const { sql, parameters } = buildPageSearchQuery({
    searchQuery,
    exclude,
    limit,
  });
  return build()
    .prepare(sql)
    .all(...parameters)
    .map((row) => row.id);
};

describe('page search', () => {
  it('puts names that start with the text first, then the latest', () => {
    expect(search('plan')).toEqual(['new', 'old', 'inside']);
  });

  it('finds text inside a Japanese name', () => {
    expect(search('定例')).toEqual(['japanese']);
  });

  it('reads wildcards as plain characters', () => {
    expect(search('0%')).toEqual(['percent']);
    expect(search('_')).toEqual([]);
  });

  it('leaves out the given pages and stops at the limit', () => {
    expect(search('plan', ['new'])).toEqual(['old', 'inside']);
    expect(search('plan', [], 1)).toEqual(['new']);
  });
});
