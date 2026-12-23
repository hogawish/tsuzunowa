import { afterAll, expect, it } from 'vitest';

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
    ask({ rows: { limit: 25, ...rows } }, as);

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
    headers,
    outsiderHeaders,
  };
};

const read = (node: DatabaseAheadOutput['nodes'][number]) =>
  new YDoc(decodeState(node.state)).getObject<{ name: string }>();
const names = (output: DatabaseAheadOutput) =>
  output.nodes.map((node) => read(node).name);

it('hands over whole rows at their current revision, in the first page', async () => {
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
});

it('only accepts the fixed order or a single Name direction', async () => {
  const f = await build();
  await f.row('Beta');
  await f.row('Alpha');
  expect(
    names(await f.askRows({ nameDirection: 'asc', locale: 'ja' }))
  ).toEqual(['Alpha', 'Beta']);
  expect(names(await f.askRows({ nameDirection: 'desc' }))).toEqual([
    'Beta',
    'Alpha',
  ]);
  for (const extra of [
    { filters: [{ fieldId: field.state }] },
    { sorts: [{ fieldId: field.tags }] },
    { include: ['row'] },
    { exclude: [] },
    { offset: 25 },
    { keyword: 'foo' },
    { nameDirection: 'other' },
  ]) {
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/workspaces/' + f.workspace.id + '/database-ahead',
      headers: f.headers,
      payload: { databaseId: f.database, rows: { limit: 2, ...extra } },
    });
    expect(response.statusCode).toBe(400);
  }
});

it('hands nothing to a user who is not in the space', async () => {
  const f = await build();
  await f.row('a');
  await f.view('a0');
  expect(
    await f.ask(
      {
        rows: { limit: 5 },
      },
      f.outsiderHeaders
    )
  ).toEqual({ nodes: [], rowCount: 0, hasMore: false });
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
      rows: { limit: 5 },
    });
  const original = config.chat.enabled;
  try {
    config.chat.enabled = true;
    expect(names(await ask())).toEqual([]);
    config.chat.enabled = false;
    expect(await ask()).toEqual({ nodes: [], rowCount: 0, hasMore: false });
  } finally {
    config.chat.enabled = original;
  }
});
