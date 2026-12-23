import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  databaseAheadRowLimit,
  generateId,
  IdType,
  type DatabaseAheadInput,
  type DatabaseAheadOutput,
  type DatabaseAheadRows,
  type FieldValue,
  type NodeAttributes,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';
import { config } from '@colanode/server/lib/config';
import { createNode, updateNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

const field = {
  title: generateId(IdType.Field),
  score: generateId(IdType.Field),
  state: generateId(IdType.Field),
  tags: generateId(IdType.Field),
  day: generateId(IdType.Field),
  done: generateId(IdType.Field),
};
const option = {
  first: generateId(IdType.SelectOption),
  second: generateId(IdType.SelectOption),
};
const options = {
  // Listed against the order they are defined in.
  [option.second]: {
    id: option.second,
    name: 'Second',
    color: 'blue',
    index: 'a1',
  },
  [option.first]: {
    id: option.first,
    name: 'First',
    color: 'gray',
    index: 'a0',
  },
};

const build = async () => {
  const ownerAccount = await createAccount();
  const outsiderAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: ownerAccount.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account: ownerAccount,
    role: 'owner',
  });
  await createUser({
    workspaceId: workspace.id,
    account: outsiderAccount,
    role: 'collaborator',
  });
  const headers = buildAuthHeader(
    (await createDevice({ accountId: ownerAccount.id })).token
  );
  const outsiderHeaders = buildAuthHeader(
    (await createDevice({ accountId: outsiderAccount.id })).token
  );
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: owner.id,
  });
  const page = await createPageNode({
    workspaceId: workspace.id,
    userId: owner.id,
    parentId: space,
    rootId: space,
  });
  const add = async (
    nodeId: string,
    attributes: NodeAttributes,
    rootId = space
  ) => {
    expect(
      await createNode({
        nodeId,
        rootId,
        workspaceId: workspace.id,
        userId: owner.id,
        attributes,
      })
    ).toBe(true);
    return nodeId;
  };

  const database = await add(generateId(IdType.Database), {
    type: 'database',
    parentId: page,
    name: 'Shelf',
    fields: {
      [field.title]: { id: field.title, type: 'text', name: 'T', index: 'a0' },
      [field.score]: {
        id: field.score,
        type: 'number',
        name: 'N',
        index: 'a1',
      },
      [field.state]: {
        id: field.state,
        type: 'select',
        name: 'S',
        index: 'a2',
        options,
      },
      [field.tags]: {
        id: field.tags,
        type: 'multi_select',
        name: 'M',
        index: 'a3',
        options,
      },
      [field.day]: { id: field.day, type: 'date', name: 'D', index: 'a4' },
      [field.done]: { id: field.done, type: 'boolean', name: 'B', index: 'a5' },
    },
  } as NodeAttributes);

  const view = (index: string, extra: object = {}) =>
    add(generateId(IdType.DatabaseView), {
      type: 'database_view',
      parentId: database,
      layout: 'table',
      name: index,
      index,
      ...extra,
    } as NodeAttributes);
  const row = (name: string, fields: Record<string, FieldValue> = {}) =>
    add(generateId(IdType.Record), {
      type: 'record',
      parentId: database,
      databaseId: database,
      name,
      fields,
    });

  const ask = async (
    input: Partial<DatabaseAheadInput>,
    as = headers
  ): Promise<DatabaseAheadOutput> => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/database-ahead`,
      headers: as,
      payload: { databaseId: database, ...input },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const askRows = (rows: Partial<DatabaseAheadRows> = {}, as = headers) =>
    ask(
      { rows: { filters: [], sorts: [], offset: 0, limit: 25, ...rows } },
      as
    );

  return {
    workspace,
    owner,
    space,
    page,
    database,
    add,
    view,
    row,
    ask,
    askRows,
    outsiderHeaders,
  };
};

const read = (node: DatabaseAheadOutput['nodes'][number]) =>
  new YDoc(decodeState(node.state)).getObject<{ name: string }>();
const names = (output: DatabaseAheadOutput) =>
  output.nodes.map((node) => read(node).name);

it('hands over whole rows at their current revision, a page at a time', async () => {
  const f = await build();
  const ids: string[] = [];
  for (const name of ['a', 'b', 'c']) ids.push(await f.row(name));
  ids.sort();
  await updateNode({
    nodeId: ids[0]!,
    userId: f.owner.id,
    workspaceId: f.workspace.id,
    updater: (attributes) =>
      ({ ...attributes, name: 'renamed' }) as NodeAttributes,
  });

  const first = await f.askRows({ limit: 2 });
  expect(first.nodes.map((node) => node.id)).toEqual(ids.slice(0, 2));
  expect(first).toMatchObject({ rowCount: 2, hasMore: true });
  expect(read(first.nodes[0]!).name).toBe('renamed');
  // The revision is that of the rename, so the stream has nothing to add.
  expect(BigInt(first.nodes[0]!.revision)).toBeGreaterThan(
    BigInt(first.nodes[1]!.revision)
  );
  expect(first.nodes[0]!.updatedBy).toBe(f.owner.id);

  const second = await f.askRows({ limit: 2, offset: 2 });
  expect(second.nodes.map((node) => node.id)).toEqual(ids.slice(2));
  expect(second).toMatchObject({ rowCount: 1, hasMore: false });
});

it('keeps to the rows named, and leaves out the ones named', async () => {
  const f = await build();
  const [a, b, c] = [await f.row('a'), await f.row('b'), await f.row('c')];
  expect(new Set(names(await f.askRows({ include: [a, c] })))).toEqual(
    new Set(['a', 'c'])
  );
  expect(names(await f.askRows({ exclude: [a, c] }))).toEqual(['b']);
  expect(await f.askRows({ include: [] })).toMatchObject({ rowCount: 0 });
  // A row of another database is not reached by naming it here.
  const other = await f.add(generateId(IdType.Database), {
    type: 'database',
    parentId: f.page,
    name: 'Other',
    fields: {},
  });
  expect(
    await f.ask({
      databaseId: other,
      rows: { filters: [], sorts: [], include: [b], offset: 0, limit: 5 },
    })
  ).toMatchObject({ nodes: [], rowCount: 0 });
});

it('hands nothing to a user who is not in the space', async () => {
  const f = await build();
  await f.row('a');
  await f.view('a0');
  expect(
    await f.ask(
      {
        definition: {},
        rows: { filters: [], sorts: [], offset: 0, limit: 5 },
      },
      f.outsiderHeaders
    )
  ).toEqual({ nodes: [], rowCount: 0, hasMore: false });
});

it('hands over what a database is drawn with, outermost first', async () => {
  const f = await build();
  const inline = await f.view('a0', { inline: true });
  const second = await f.view('a2');
  const first = await f.view('a1');
  const path = [f.space, f.page, f.database];

  const ids = async (viewId?: string) =>
    (await f.ask({ definition: { viewId } })).nodes.map((node) => node.id);
  expect(await ids()).toEqual([...path, first]);
  expect(await ids(second)).toEqual([...path, second]);
  expect(await ids(inline)).toEqual([...path, inline]);
  expect(await ids(generateId(IdType.DatabaseView))).toEqual([...path, first]);
});

it('refuses more rows than one request may ask for', async () => {
  const f = await build();
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${f.workspace.id}/database-ahead`,
    headers: f.outsiderHeaders,
    payload: {
      databaseId: f.database,
      rows: {
        filters: [],
        sorts: [],
        offset: 0,
        limit: databaseAheadRowLimit + 1,
      },
    },
  });
  expect(response.statusCode).toBe(400);
});

it('applies the chat policy the stream applies', async () => {
  const f = await build();
  const channel = await f.add(generateId(IdType.Channel), {
    type: 'channel',
    name: 'Hidden',
    parentId: f.space,
  });
  const database = await f.add(generateId(IdType.Database), {
    type: 'database',
    parentId: channel,
    name: 'In a channel',
    fields: {},
  });
  await f.add(generateId(IdType.Record), {
    type: 'record',
    parentId: database,
    databaseId: database,
    name: 'Hidden row',
    fields: {},
  });
  const ask = () =>
    f.ask({
      databaseId: database,
      rows: { filters: [], sorts: [], offset: 0, limit: 5 },
    });
  const original = config.chat.enabled;
  try {
    config.chat.enabled = true;
    expect(names(await ask())).toEqual(['Hidden row']);
    config.chat.enabled = false;
    expect(await ask()).toEqual({ nodes: [], rowCount: 0, hasMore: false });
  } finally {
    config.chat.enabled = original;
  }
});

let shelf: Awaited<ReturnType<typeof build>>;
beforeAll(async () => {
  shelf = await build();
  await shelf.row('ten', {
    [field.title]: { type: 'text', value: 'Banana' },
    [field.score]: { type: 'number', value: 10 },
    [field.state]: { type: 'string', value: option.second },
    [field.tags]: { type: 'string_array', value: [option.first] },
    [field.day]: { type: 'string', value: '2026-03-10' },
    [field.done]: { type: 'boolean', value: true },
  });
  await shelf.row('nine', {
    [field.title]: { type: 'text', value: 'apple' },
    [field.score]: { type: 'number', value: 9 },
    [field.state]: { type: 'string', value: option.first },
    [field.tags]: {
      type: 'string_array',
      value: [option.second, option.first],
    },
    [field.day]: { type: 'string', value: '2026-03-20' },
    [field.done]: { type: 'boolean', value: false },
  });
  await shelf.row('blank');
});

const sortBy = (fieldId: string, direction: 'asc' | 'desc' = 'asc') => ({
  sorts: [{ id: 's', fieldId, direction }],
});

it.each([
  ['a name', sortBy('name'), ['blank', 'nine', 'ten']],
  // As words rather than as bytes, where capitals would come first.
  ['text', sortBy(field.title), ['blank', 'nine', 'ten']],
  ['numbers as numbers', sortBy(field.score), ['blank', 'nine', 'ten']],
  ['numbers down', sortBy(field.score, 'desc'), ['blank', 'ten', 'nine']],
  ['options as defined', sortBy(field.state), ['nine', 'ten', 'blank']],
  ['options down', sortBy(field.state, 'desc'), ['ten', 'nine', 'blank']],
  ['the first tag', sortBy(field.tags), ['ten', 'nine', 'blank']],
  ['a checkbox', sortBy(field.done), ['blank', 'nine', 'ten']],
])('sorts by %s the way the table does', async (_name, rows, expected) => {
  expect(names(await shelf.askRows(rows))).toEqual(expected);
});

it('sorts for a reader in Japanese', async () => {
  const output = await shelf.askRows({ ...sortBy('name'), locale: 'ja-JP' });
  expect(names(output)).toEqual(['blank', 'nine', 'ten']);
});

const filterBy = (fieldId: string, operator: string, value?: unknown) => ({
  id: operator,
  type: 'field' as const,
  fieldId,
  operator,
  value: value as string,
});

it.each([
  [filterBy('name', 'contains', 'N'), ['blank', 'nine', 'ten']],
  [filterBy('name', 'starts_with', 'ni'), ['nine']],
  [filterBy(field.title, 'is_empty'), ['blank']],
  [filterBy(field.title, 'is_not_equal_to', 'apple'), ['ten']],
  [filterBy(field.score, 'is_greater_than', 9), ['ten']],
  [filterBy(field.score, 'is_less_than_or_equal_to', 9), ['nine']],
  [filterBy(field.state, 'is_in', [option.first]), ['nine']],
  [filterBy(field.state, 'is_not_empty'), ['nine', 'ten']],
  [filterBy(field.tags, 'is_in', [option.second]), ['nine']],
  [filterBy(field.tags, 'is_not_in', [option.second]), ['blank', 'ten']],
  [filterBy(field.tags, 'is_empty'), ['blank']],
  [filterBy(field.day, 'is_after', '2026-03-10'), ['nine']],
  [filterBy(field.day, 'is_on_or_before', '2026-03-10'), ['ten']],
  [filterBy(field.done, 'is_true'), ['ten']],
  [filterBy(field.done, 'is_false'), ['blank', 'nine']],
  // One the table cannot read is one it does not apply.
  [filterBy(field.score, 'is_equal_to', 'text'), ['blank', 'nine', 'ten']],
  [filterBy('gone', 'is_empty'), ['blank', 'nine', 'ten']],
])('filters by $operator', async (filter, expected) => {
  const output = await shelf.askRows({ filters: [filter] });
  expect(names(output).sort()).toEqual(expected);
});

it('combines filters, and joins a group with "or"', async () => {
  const nine = filterBy(field.score, 'is_equal_to', 9);
  const ten = filterBy(field.score, 'is_equal_to', 10);
  const both = await shelf.askRows({ filters: [nine, ten] });
  expect(both).toMatchObject({ rowCount: 0, hasMore: false });
  const either = await shelf.askRows({
    filters: [{ id: 'g', type: 'group', operator: 'or', filters: [nine, ten] }],
  });
  expect(names(either).sort()).toEqual(['nine', 'ten']);
});
