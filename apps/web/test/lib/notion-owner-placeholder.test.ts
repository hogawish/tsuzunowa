import { expect, it } from 'vitest';

import {
  folderIndex,
  linkedDatabaseOwner,
  type Collection,
} from '@colanode/ui/lib/notion-import-rows';
const owner = 'a'.repeat(32),
  rowId = 'c'.repeat(32);
const declaration = {
  path: `Books ${owner}.csv`,
  kind: 'database' as const,
  columns: ['Name'],
};
type EvidenceNode = {
  path: string;
  kind: 'database' | 'record' | 'page';
  columns?: string[];
  parent?: string;
};
const items = new Map<string, EvidenceNode>([[declaration.path, declaration]]);
const table: Collection = {
  index: 0,
  name: 'Books',
  standalone: false,
  widths: [],
  ownerId: owner,
  rows: [
    { values: ['Name'] },
    {
      notionId: rowId,
      values: ['Untitled'],
      evidence: [{ text: 'Untitled', href: `Books ${owner}.html` }],
    },
  ],
};
const resolve = (
  input: Collection = table,
  declared: typeof declaration | undefined = declaration,
  bodies?: Map<string, EvidenceNode | null>
) =>
  linkedDatabaseOwner(
    input,
    'Shelf.html',
    items,
    folderIndex(items, []),
    undefined,
    declared,
    undefined,
    undefined,
    bodies
  );
it('ignores a missing untitled link only with the exact declared database identity', () => {
  expect(resolve().kind).toBe('database');
  expect(
    linkedDatabaseOwner(table, 'Shelf.html', items, folderIndex(items, [])).kind
  ).not.toBe('database');
  expect(
    resolve(table, { ...declaration, path: `Other ${'b'.repeat(32)}.csv` }).kind
  ).not.toBe('database');
});
it('does not discard explicit Body page evidence, ambiguous row IDs or real titles', () => {
  const explicit: Collection = {
    ...table,
    rows: [
      { values: ['Name', 'Body page'] },
      {
        notionId: rowId,
        values: ['Untitled', 'link'],
        evidence: [
          { text: 'Untitled' },
          { text: 'link', href: `Books ${owner}.html` },
        ],
      },
    ],
  };
  expect(resolve(explicit).kind).not.toBe('database');
  expect(
    resolve(
      table,
      declaration,
      new Map([
        [
          rowId,
          {
            path: `Other/Row ${rowId}.html`,
            kind: 'record',
            parent: 'other-database',
          },
        ],
      ])
    ).kind
  ).not.toBe('database');
  expect(resolve(table, declaration, new Map([[rowId, null]])).kind).not.toBe(
    'database'
  );
  expect(
    resolve({
      ...table,
      rows: [table.rows[0]!, { ...table.rows[1]!, values: ['Actual row'] }],
    }).kind
  ).not.toBe('database');
});
