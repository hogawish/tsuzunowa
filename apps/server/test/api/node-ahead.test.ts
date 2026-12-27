import { afterAll, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  type NodeAheadOutput,
  type NodeAttributes,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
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

const build = async () => {
  const [ownerAccount, outsiderAccount] = [
    await createAccount(),
    await createAccount(),
  ];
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
  const signIn = async (accountId: string) =>
    buildAuthHeader((await createDevice({ accountId })).token);
  const headers = await signIn(ownerAccount.id);
  const outsiderHeaders = await signIn(outsiderAccount.id);
  const scope = { workspaceId: workspace.id, userId: owner.id };
  const space = await createSpaceNode(scope);
  const page = (parentId: string, rootId = space) =>
    createPageNode({ ...scope, parentId, rootId });
  const add = async (
    type: IdType,
    attributes: Record<string, unknown>,
    rootId = space
  ) => {
    const nodeId = generateId(type);
    expect(
      await createNode({
        nodeId,
        rootId,
        ...scope,
        attributes: attributes as NodeAttributes,
      })
    ).toBe(true);
    return nodeId;
  };
  const table = async (parentId: string, rootId = space) => {
    const id = await add(
      IdType.Database,
      { type: 'database', parentId, name: 'Table', fields: {} },
      rootId
    );
    const view = (index: string) =>
      add(
        IdType.DatabaseView,
        {
          type: 'database_view',
          parentId: id,
          layout: 'table',
          name: index,
          index,
        },
        rootId
      );
    return { id, views: [await view('a0'), await view('a1')] };
  };
  const write = async (
    nodeId: string,
    blocks: { id: string; type: string; attrs?: object }[]
  ) => {
    await database
      .insertInto('documents')
      .values({
        id: nodeId,
        workspace_id: workspace.id,
        content: JSON.stringify({
          type: 'rich_text',
          blocks: Object.fromEntries(
            blocks.map((block, index) => [
              block.id,
              { parentId: nodeId, index: `a${index}`, ...block },
            ])
          ),
        }),
        created_at: new Date(),
        created_by: owner.id,
        revision: 1n as never,
      })
      .execute();
  };
  const send = (payload: object, as = headers) =>
    app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/node-ahead`,
      headers: as,
      payload,
    });
  const ask = async (nodeId: string, as = headers) => {
    const response = await send({ nodeId }, as);
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as NodeAheadOutput).nodes;
  };
  return {
    ...scope,
    scope,
    space,
    page,
    add,
    table,
    write,
    send,
    ask,
    outsiderHeaders,
  };
};
const idsOf = (nodes: NodeAheadOutput['nodes']) => nodes.map((node) => node.id);

it('hands over the page with everything above it, from the top down', async () => {
  const f = await build();
  const outer = await f.page(f.space);
  await f.page(outer);
  const opened = await f.page(outer);
  await updateNode({
    nodeId: opened,
    ...f.scope,
    updater: (attributes) =>
      ({ ...attributes, name: 'Renamed' }) as NodeAttributes,
  });
  const nodes = await f.ask(opened);
  expect(idsOf(nodes)).toEqual([f.space, outer, opened]);
  expect(nodes.every((node) => node.rootId === f.space)).toBe(true);
  expect(
    new YDoc(decodeState(nodes[2]!.state)).getObject<{ name: string }>().name
  ).toBe('Renamed');
});

it('adds what the page shows, without rows or things it does not name', async () => {
  const f = await build();
  const opened = await f.page(f.space);
  const own = await f.table(opened);
  const linked = await f.table(f.space);
  const unnamed = await f.table(opened);
  const child = await f.page(opened);
  const row = await f.add(IdType.Record, {
    type: 'record',
    parentId: own.id,
    databaseId: own.id,
    name: 'Row',
    fields: {},
  });
  await f.write(opened, [
    { id: own.id, type: 'database', attrs: { inline: true } },
    {
      id: generateId(IdType.Block),
      type: 'database',
      attrs: { sourceDatabaseId: linked.id, sourceViewId: linked.views[1] },
    },
    { id: child, type: 'page' },
    { id: generateId(IdType.Block), type: 'paragraph' },
  ]);
  const ids = idsOf(await f.ask(opened));
  expect(ids.slice(0, 2)).toEqual([f.space, opened]);
  expect(new Set(ids)).toEqual(
    new Set([
      f.space,
      opened,
      own.id,
      ...own.views,
      linked.id,
      ...linked.views,
      child,
    ])
  );
  // The view the embed opens on is the first of them.
  expect(ids[4]).toBe(linked.views[1]);
  expect(ids).not.toContain(unnamed.id);
  expect(ids).not.toContain(row);
});

it('gives the views of a database that is opened itself', async () => {
  const f = await build();
  const table = await f.table(f.space);
  expect(new Set(idsOf(await f.ask(table.id)))).toEqual(
    new Set([f.space, table.id, ...table.views])
  );
});

it('leaves out what belongs to another space', async () => {
  const f = await build();
  const other = await createSpaceNode(f.scope);
  const elsewhere = await f.table(other, other);
  const opened = await f.page(f.space);
  await f.write(opened, [
    {
      id: generateId(IdType.Block),
      type: 'database',
      attrs: { sourceDatabaseId: elsewhere.id },
    },
  ]);
  expect(idsOf(await f.ask(opened))).toEqual([f.space, opened]);
});

it('hands nothing to someone outside the space, or for an unknown node', async () => {
  const f = await build();
  const opened = await f.page(f.space);
  expect(await f.ask(opened, f.outsiderHeaders)).toEqual([]);
  expect(await f.ask(generateId(IdType.Page))).toEqual([]);
  const other = await build();
  expect(await other.ask(opened)).toEqual([]);
  expect((await f.send({ nodeId: opened, extra: true })).statusCode).toBe(400);
});

it('never hands over a conversation', async () => {
  const f = await build();
  const channel = await f.add(IdType.Channel, {
    type: 'channel',
    name: 'Hidden',
    parentId: f.space,
  });
  const inside = await f.table(channel);
  const opened = await f.page(f.space);
  await f.write(opened, [{ id: inside.id, type: 'database' }]);
  const original = config.chat.enabled;
  try {
    for (const enabled of [true, false]) {
      config.chat.enabled = enabled;
      expect(await f.ask(channel)).toEqual([]);
      expect(await f.ask(inside.id)).toEqual([]);
      expect(idsOf(await f.ask(opened))).toEqual([f.space, opened]);
    }
  } finally {
    config.chat.enabled = original;
  }
});
