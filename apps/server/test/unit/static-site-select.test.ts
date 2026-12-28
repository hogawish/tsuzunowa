import { expect, it } from 'vitest';

import type { FieldAttributes, SortableRecord } from '@colanode/core';
import {
  selectViews,
  type SiteView,
} from '@colanode/server/lib/static-site/select-views';

const option = (id: string, index: string) => ({
  id,
  index,
  name: id,
  color: 'gray',
});
const fields: Record<string, FieldAttributes> = {
  state: {
    id: 'state',
    type: 'select',
    name: 'State',
    index: 'a',
    options: { todo: option('todo', 'a'), done: option('done', 'b') },
  },
  note: { id: 'note', type: 'text', name: 'Note', index: 'b' },
  cost: { id: 'cost', type: 'number', name: 'Cost', index: 'c' },
  due: { id: 'due', type: 'date', name: 'Due', index: 'd' },
};
const record = (
  id: string,
  state: string | null,
  cost: number
): SortableRecord => ({
  id,
  name: `Record ${id}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'me',
  fields: {
    ...(state && { state: { type: 'string', value: state } }),
    cost: { type: 'number', value: cost },
  },
});
const records = [
  record('a', 'todo', 3),
  record('b', 'done', 1),
  record('c', 'done', 2),
  record('d', null, 0),
  record('e', 'deleted-option', 9),
];
const view = (id: string, extra: Partial<SiteView> = {}): SiteView => ({
  id,
  type: 'database_view',
  parentId: 'db',
  layout: 'table',
  name: id,
  index: id,
  ...extra,
});
const select = (
  views: SiteView[],
  extra: Partial<Parameters<typeof selectViews>[0]> = {}
) => selectViews({ fields, views, records, userId: 'me', ...extra });
const onlyDone: Partial<SiteView> = {
  filters: {
    f: {
      id: 'f',
      type: 'field',
      fieldId: 'state',
      operator: 'is_in',
      value: ['done'],
    },
  },
};
const hide = (...ids: string[]) => ({
  fields: Object.fromEntries(ids.map((id) => [id, { id, display: false }])),
});

it('leaves out every row and column no view shows', async () => {
  const result = await select([
    view('v', { ...onlyDone, ...hide('state', 'cost') }),
  ]);
  expect([...result.records.keys()]).toEqual(['b', 'c']);
  expect([...result.records.get('b')!]).toEqual(['note', 'due']);
  expect(result.views[0]!.fields.map(({ field }) => field.id)).toEqual([
    'note',
    'due',
  ]);
});

it('gives a row only the columns of the views it is in', async () => {
  const result = await select([
    view('v1', { ...onlyDone, ...hide('note', 'due') }),
    view('v2', { recordIds: ['a', 'b'], ...hide('state', 'cost', 'due') }),
  ]);
  const shown = (id: string) => [...result.records.get(id)!].sort();
  expect(shown('a')).toEqual(['note']);
  expect(shown('b')).toEqual(['cost', 'note', 'state']);
  expect(shown('c')).toEqual(['cost', 'state']);
  expect(result.records.has('d')).toBe(false);
});

it('honours chosen rows only while they are turned on', async () => {
  const chosen = { recordIds: ['a'] };
  expect([...(await select([view('v', chosen)])).records.keys()]).toEqual([
    'a',
  ]);
  expect(
    (await select([view('v', { ...chosen, recordIdsEnabled: false })])).records
      .size
  ).toBe(5);
});

it('exports nothing through a view the reader cannot reach', async () => {
  const inline = view('v', { inline: true });
  expect((await select([inline])).records.size).toBe(0);
  expect(
    (await select([inline], { embeddedViewIds: new Set(['v']) })).records.size
  ).toBe(5);
  expect((await select([])).records.size).toBe(0);
});

it('groups a board like the screen and leaves out a card in no column', async () => {
  const result = await select([
    view('v', {
      layout: 'board',
      groupBy: 'state',
      boardCardOrder: { [JSON.stringify(['state', 'done'])]: ['c', 'b'] },
    }),
  ]);
  expect(result.views[0]!.board!.columns).toEqual([
    { value: 'todo', recordIds: ['a'] },
    { value: 'done', recordIds: ['c', 'b'] },
    { value: null, recordIds: ['d'] },
  ]);
  expect(result.records.has('e')).toBe(false);
  expect([...result.records.get('a')!]).toEqual(['state']);
});

it.each(['board', 'calendar'] as const)(
  'shows no rows in a %s nobody has grouped',
  async (layout) => {
    expect((await select([view('v', { layout })])).records.size).toBe(0);
  }
);

it('tells the dates a timeline places a record by, and no other field', async () => {
  const timeline = { startFieldId: 'due', endFieldId: 'cost' };
  const result = await select([
    view('v', { timeline, ...hide('state', 'note', 'cost', 'due') }),
  ]);
  expect([...result.records.get('a')!]).toEqual(['due']);
  expect(
    (await select([view('v', { timeline: { startFieldId: null } })])).records
      .size
  ).toBe(0);
});

it('keeps the order of the view without giving away what it sorts by', async () => {
  const sorts = { s: { id: 's', fieldId: 'cost', direction: 'desc' } } as const;
  const sorted = view('v', { sorts, ...hide('cost') });
  const result = await select([sorted]);
  expect(result.views[0]!.recordIds).toEqual(['e', 'a', 'c', 'b', 'd']);
  expect(result.records.get('a')!.has('cost')).toBe(false);

  const arranged = { manualSort: true, manualRowOrder: ['d', 'b'] };
  expect(
    (await select([{ ...sorted, ...arranged }])).views[0]!.recordIds
  ).toEqual(['d', 'b', 'e', 'a', 'c']);
  // Only a table can set its sorts aside.
  expect(
    (await select([{ ...sorted, ...arranged, layout: 'list' }])).views[0]!
      .recordIds
  ).toEqual(['e', 'a', 'c', 'b', 'd']);
});

it('gives away only the names of the records on a canvas', async () => {
  const result = await select([view('v', { layout: 'canvas' })]);
  expect(result.records.size).toBe(5);
  expect(result.records.get('a')!.size).toBe(0);
});

it('adds every row and column only when asked to', async () => {
  const result = await select([view('v', { ...onlyDone, ...hide('cost') })], {
    everything: { name: 'All rows' },
  });
  expect(result.views.map(({ name }) => name)).toEqual(['v', 'All rows']);
  expect(result.records.size).toBe(5);
  expect(result.records.get('d')!.has('cost')).toBe(true);
});
