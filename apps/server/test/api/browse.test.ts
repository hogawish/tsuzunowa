import { EventEmitter } from 'node:events';

import { sql } from 'kysely';
import { afterAll, expect, it } from 'vitest';
import type { WebSocket } from 'ws';

import {
  generateId,
  IdType,
  type Message,
  type NodeAttributes,
  workspaceRootHeadersSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { browseChildrenQuery } from '@colanode/server/lib/browse';
import { config } from '@colanode/server/lib/config';
import { SocketConnection } from '@colanode/server/services/socket-connection';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

const fixture = async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const member = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'collaborator',
  });
  const { token, device } = await createDevice({ accountId: account.id });
  const headers = buildAuthHeader(token);
  const prefix = `/client/v1/workspaces/${workspace.id}/browse`;
  const get = (suffix = '') =>
    app.inject({ method: 'GET', url: prefix + suffix, headers });
  const rootHeadersUrl = `/client/v1/workspaces/${workspace.id}/root-headers`;
  const getRootHeaders = (suffix = '') =>
    app.inject({ method: 'GET', url: rootHeadersUrl + suffix, headers });
  const syncGrant = (nodeIds: string[]) =>
    database
      .insertInto('collaborations')
      .values(
        nodeIds.map((node_id) => ({
          node_id,
          workspace_id: workspace.id,
          collaborator_id: member.id,
          role: 'viewer',
          created_at: new Date(),
          created_by: member.id,
        }))
      )
      .execute();
  const putNode = async (
    id: string,
    rootId: string,
    attributes: NodeAttributes
  ) => {
    await database
      .insertInto('nodes')
      .values({
        id,
        workspace_id: workspace.id,
        root_id: rootId,
        revision: '1',
        attributes: JSON.stringify(attributes),
        created_at: new Date(),
        created_by: member.id,
      })
      .execute();
    return id;
  };
  const grant = (pageId: string) =>
    database
      .insertInto('page_shares')
      .values({ page_id: pageId, viewer_id: member.id })
      .execute();
  return {
    workspace,
    member,
    prefix,
    headers,
    get,
    rootHeadersUrl,
    getRootHeaders,
    syncGrant,
    putNode,
    grant,
    account,
    device,
  };
};

it('notifies an on-demand reader of changes without subscribing to content', async () => {
  const own = await fixture();
  const foreign = await fixture();
  const sent: Message[] = [];
  const emitter = Object.assign(new EventEmitter(), {
    send: (value: string) => sent.push(JSON.parse(value)),
  });
  const connection = new SocketConnection(
    {
      id: 'browse-watch-test',
      accountId: own.account.id,
      deviceId: own.device.id,
      client: {
        ip: '127.0.0.1',
        platform: 'test',
        type: 'web',
        version: 'test',
      },
    },
    emitter as unknown as WebSocket,
    () => {}
  );
  const dispatch = connection as unknown as {
    handleMessage: (message: Message) => Promise<void>;
  };
  await dispatch.handleMessage({
    type: 'workspace.watch',
    userId: own.member.id,
  });
  await dispatch.handleMessage({
    type: 'workspace.watch',
    userId: foreign.member.id,
  });
  await connection.handleEvent({
    type: 'workspace.updated',
    workspaceId: foreign.workspace.id,
  });
  expect(sent).toEqual([]);
  await connection.handleEvent({
    type: 'workspace.updated',
    workspaceId: own.workspace.id,
  });
  expect(sent).toEqual([
    { type: 'workspace.updated', workspaceId: own.workspace.id },
  ]);
  sent.length = 0;
  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', own.member.id)
    .execute();
  await connection.handleEvent({
    type: 'workspace.updated',
    workspaceId: own.workspace.id,
  });
  expect(sent).toEqual([]);
});

it('enforces live Space, direct Page and group grants with no ancestor or cross-reference titles', async () => {
  const f = await fixture();
  const foreign = await fixture();
  const outsideSpace = generateId(IdType.Space);
  await foreign.putNode(outsideSpace, outsideSpace, {
    type: 'space',
    name: 'Outside workspace',
    visibility: 'private',
    collaborators: { [foreign.member.id]: 'admin' },
  });
  const hidden = generateId(IdType.Space);
  const direct = generateId(IdType.Space);
  const groupSpace = generateId(IdType.Space);
  const page = generateId(IdType.Page);
  const groupPage = generateId(IdType.Page);
  const nested = generateId(IdType.Page);
  const privateSibling = generateId(IdType.Page);
  const folder = generateId(IdType.Folder);
  const groupFolder = generateId(IdType.Folder);
  const folderPage = generateId(IdType.Page);
  const db = generateId(IdType.Database);
  const row = generateId(IdType.Record);
  const badRow = generateId(IdType.Record);
  await f.putNode(hidden, hidden, {
    type: 'space',
    name: 'Hidden Space',
    visibility: 'private',
    collaborators: {},
  });
  await f.putNode(direct, direct, {
    type: 'space',
    name: 'Direct Space',
    visibility: 'private',
    collaborators: { [f.member.id]: 'viewer' },
    pageReferences: {
      [privateSibling]: true,
      [outsideSpace]: true,
      [page]: true,
    },
  });
  await f.putNode(groupSpace, groupSpace, {
    type: 'space',
    name: 'Group Space',
    visibility: 'private',
    collaborators: {},
  });
  await f.putNode(groupFolder, groupSpace, {
    type: 'folder',
    name: 'Group folder',
    parentId: groupSpace,
  });
  await f.putNode(folderPage, groupSpace, {
    type: 'page',
    name: 'Folder page',
    parentId: groupFolder,
  });
  await f.putNode(page, hidden, {
    type: 'page',
    name: 'Shared',
    parentId: hidden,
  });
  await f.putNode(groupPage, hidden, {
    type: 'page',
    name: 'Group Page',
    parentId: hidden,
  });
  await f.putNode(privateSibling, hidden, {
    type: 'page',
    name: 'Private sibling',
    parentId: hidden,
  });
  await f.putNode(nested, hidden, {
    type: 'page',
    name: 'Nested',
    parentId: page,
  });
  await f.putNode(folder, hidden, {
    type: 'folder',
    name: 'Private folder',
    parentId: page,
  });
  await f.putNode(db, hidden, {
    type: 'database',
    name: 'Owned database',
    parentId: page,
    fields: {},
  });
  await f.putNode(row, hidden, {
    type: 'record',
    name: 'Visible row',
    parentId: db,
    databaseId: db,
    fields: {
      private: { type: 'string', value: 'Field contents stay server side' },
    },
  });
  await f.putNode(badRow, hidden, {
    type: 'record',
    name: 'Wrong database ID',
    parentId: db,
    databaseId: outsideSpace,
    fields: {},
  });
  await f.grant(page);
  const groupId = generateId(IdType.Space);
  const provenance = {
    workspace_id: f.workspace.id,
    group_id: groupId,
    created_by: f.member.id,
  };
  await database
    .insertInto('workspace_groups')
    .values({
      id: groupId,
      workspace_id: f.workspace.id,
      name: 'Internal group label',
      description: '',
      created_by: f.member.id,
      updated_by: f.member.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_members')
    .values({ ...provenance, user_id: f.member.id })
    .execute();
  await database
    .insertInto('workspace_group_grants')
    .values(
      [page, groupSpace, groupPage].map((target_id) => ({
        ...provenance,
        target_id,
        role: 'viewer' as const,
      }))
    )
    .execute();
  await database
    .insertInto('collaborations')
    .values({
      workspace_id: f.workspace.id,
      collaborator_id: f.member.id,
      node_id: groupSpace,
      role: 'viewer',
      group_role: 'viewer',
      created_at: new Date(),
      created_by: f.member.id,
    })
    .execute();
  expect((await f.getRootHeaders()).json()).toEqual({
    items: [{ id: groupSpace, kind: 'space', name: 'Group Space' }],
    nextCursor: null,
  });

  expect((await app.inject({ method: 'GET', url: f.prefix })).statusCode).toBe(
    401
  );
  expect(
    (
      await app.inject({
        method: 'GET',
        url: foreign.prefix,
        headers: f.headers,
      })
    ).statusCode
  ).toBe(403);
  const roots = await f.get();
  expect(roots.statusCode).toBe(200);
  expect(roots.headers['cache-control']).toBe('private, no-store');
  expect(roots.json()).toEqual({
    items: [
      { id: direct, kind: 'space', name: 'Direct Space' },
      { id: groupSpace, kind: 'space', name: 'Group Space' },
      { id: page, kind: 'page', name: 'Shared' },
      { id: groupPage, kind: 'page', name: 'Group Page' },
    ].sort((a, b) => a.id.localeCompare(b.id)),
    nextCursor: null,
  });
  expect((await f.get(`/${direct}/children`)).json()).toEqual({
    items: [],
    nextCursor: null,
  });
  expect((await f.get(`/${groupFolder}/children`)).json()).toEqual({
    items: [{ id: folderPage, kind: 'page', name: 'Folder page' }],
    nextCursor: null,
  });
  expect((await f.get(`/${page}/children`)).json()).toEqual({
    items: [
      { id: db, kind: 'database', name: 'Owned database' },
      { id: nested, kind: 'page', name: 'Nested' },
    ].sort((a, b) => a.id.localeCompare(b.id)),
    nextCursor: null,
  });
  const visibleRow = { id: row, kind: 'record', name: 'Visible row' };
  expect((await f.get(`/${db}/children`)).json()).toEqual({
    items: [visibleRow],
    nextCursor: null,
  });
  expect((await f.get(`/${row}`)).json()).toEqual(visibleRow);
  const missing = await f.get('/does-not-exist');
  expect(missing.statusCode).toBe(404);
  for (const url of [
    hidden,
    privateSibling,
    folder,
    outsideSpace,
    badRow,
    `${row}/children`,
  ]) {
    const response = await f.get(`/${url}`);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual(missing.json());
  }

  // A move changes the live parent. Keep the old root ID and even reinsert the
  // stale child-index entry to prove they can confer neither access nor titles.
  await database
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify({
        type: 'page',
        name: 'Nested',
        parentId: direct,
      }),
    })
    .where('id', '=', nested)
    .execute();
  await database
    .insertInto('node_paths')
    .values({
      ancestor_id: page,
      descendant_id: nested,
      workspace_id: f.workspace.id,
      level: 1,
    })
    .onConflict((conflict) => conflict.doNothing())
    .execute();
  expect((await f.get(`/${direct}/children`)).json().items).toEqual([
    { id: nested, kind: 'page', name: 'Nested' },
  ]);
  expect((await f.get(`/${page}/children`)).json().items).toEqual([
    { id: db, kind: 'database', name: 'Owned database' },
  ]);

  await database
    .deleteFrom('workspace_group_members')
    .where('group_id', '=', groupId)
    .execute();
  expect((await f.get(`/${groupSpace}`)).statusCode).toBe(404);
  expect((await f.get(`/${groupFolder}/children`)).statusCode).toBe(404);
  expect((await f.get(`/${groupPage}/children`)).statusCode).toBe(404);
  expect((await f.getRootHeaders()).json()).toEqual({
    items: [],
    nextCursor: null,
  });
  expect((await f.get(`/${page}`)).statusCode).toBe(200);
  await database
    .deleteFrom('page_shares')
    .where('page_id', '=', page)
    .execute();
  expect((await f.get(`/${page}`)).statusCode).toBe(404);
  expect((await f.get(`/${db}/children`)).statusCode).toBe(404);
  expect((await f.get()).json()).toEqual({
    items: [{ id: direct, kind: 'space', name: 'Direct Space' }],
    nextCursor: null,
  });
  expect((await f.get(`/${nested}`)).statusCode).toBe(200);
  await database
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify({
        type: 'space',
        name: 'Direct Space',
        visibility: 'private',
        collaborators: {},
      }),
    })
    .where('id', '=', direct)
    .execute();
  expect((await f.get(`/${nested}`)).statusCode).toBe(404);
  expect((await f.get()).json()).toEqual({ items: [], nextCursor: null });
  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', f.member.id)
    .execute();
  expect((await f.get()).statusCode).toBe(403);
});

it('returns only live, authorized sync root headers under the current chat policy', async () => {
  const f = await fixture();
  const foreign = await fixture();
  const space = generateId(IdType.Space);
  const privateSpace = generateId(IdType.Space);
  const revoked = generateId(IdType.Space);
  const deleted = generateId(IdType.Space);
  const foreignSpace = generateId(IdType.Space);
  const chat = generateId(IdType.Chat);
  const privateChat = generateId(IdType.Chat);
  const sharedPage = generateId(IdType.Page);
  const channel = generateId(IdType.Channel);
  const spaceAttributes = {
    type: 'space',
    name: 'Visible Space',
    description: 'Sensitive description',
    visibility: 'private',
    collaborators: { [f.member.id]: 'viewer' },
  } as const;
  for (const id of [space, revoked, deleted]) {
    await f.putNode(id, id, spaceAttributes);
  }
  await foreign.putNode(foreignSpace, foreignSpace, spaceAttributes);
  await f.putNode(privateSpace, privateSpace, {
    ...spaceAttributes,
    collaborators: {},
  });
  await f.putNode(chat, chat, {
    type: 'chat',
    collaborators: { [f.member.id]: 'viewer', [foreign.member.id]: 'viewer' },
  });
  await f.putNode(privateChat, privateChat, {
    type: 'chat',
    collaborators: { [foreign.member.id]: 'viewer' },
  });
  await f.putNode(sharedPage, space, {
    type: 'page',
    name: 'Shared Page',
    parentId: space,
  });
  await f.grant(sharedPage);
  await f.putNode(channel, space, {
    type: 'channel',
    name: 'Channel',
    parentId: space,
  });
  await f.syncGrant([
    space,
    privateSpace,
    revoked,
    deleted,
    foreignSpace,
    chat,
    privateChat,
    channel,
  ]);
  await database.deleteFrom('nodes').where('id', '=', deleted).execute();
  await database
    .updateTable('collaborations')
    .set({ deleted_at: new Date(), deleted_by: f.member.id })
    .where('node_id', '=', revoked)
    .execute();

  expect((await app.inject({ url: f.rootHeadersUrl })).statusCode).toBe(401);
  expect(
    (await app.inject({ url: foreign.rootHeadersUrl, headers: f.headers }))
      .statusCode
  ).toBe(403);

  const spaceHeader = { id: space, kind: 'space', name: 'Visible Space' };
  const active = {
    items: [spaceHeader, { id: chat, kind: 'chat', name: null }].sort(
      (a, b) => a.id.localeCompare(b.id)
    ),
    nextCursor: null,
  };
  const previousChatPolicy = config.chat.enabled;
  try {
    config.chat.enabled = true;
    const headers = await f.getRootHeaders();
    expect(headers.statusCode).toBe(200);
    expect(headers.headers['cache-control']).toBe('private, no-store');
    expect(headers.json()).toEqual(active);
    config.chat.enabled = false;
    expect((await f.getRootHeaders()).json()).toEqual({
      items: [spaceHeader],
      nextCursor: null,
    });
    config.chat.enabled = true;
    expect((await f.getRootHeaders()).json()).toEqual(active);
  } finally {
    config.chat.enabled = previousChatPolicy;
  }

  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', f.member.id)
    .execute();
  expect((await f.getRootHeaders()).statusCode).toBe(403);
});

it('pages root headers in immutable ID order', async () => {
  const f = await fixture();
  const root = generateId(IdType.Space);
  const ids = Array.from(
    { length: 42 },
    (_, i) => `${root.slice(0, 20)}-${String(i).padStart(2, '0')}`
  );
  for (const id of ids) {
    await f.putNode(id, id, {
      type: 'space',
      name: 'Identical name',
      visibility: 'private',
      collaborators: { [f.member.id]: 'viewer' },
    });
  }
  await f.syncGrant(ids);

  const first = await f.getRootHeaders();
  expect(first.statusCode).toBe(200);
  const firstPage = workspaceRootHeadersSchema.parse(first.json());
  expect(firstPage.items.map(({ id }) => id)).toEqual(ids.slice(0, 40));
  expect(firstPage.nextCursor).toBe(ids[39]);

  const next = await f.getRootHeaders(`?cursor=${firstPage.nextCursor}`);
  expect(next.statusCode).toBe(200);
  const nextPage = workspaceRootHeadersSchema.parse(next.json());
  expect(nextPage.items.map(({ id }) => id)).toEqual(ids.slice(40));
  expect(nextPage.nextCursor).toBeNull();
  expect((await f.getRootHeaders('?cursor=%25')).statusCode).toBe(400);
});

it('pages visible roots and database records in immutable ID order', async () => {
  const f = await fixture();
  const root = generateId(IdType.Space);
  const db = generateId(IdType.Database);
  await f.putNode(root, root, {
    type: 'space',
    name: 'Accessible',
    visibility: 'private',
    collaborators: { [f.member.id]: 'viewer' },
  });
  await f.putNode(db, root, {
    type: 'database',
    parentId: root,
    fields: {},
    name: 'Rows',
  });
  const ids = Array.from(
    { length: 42 },
    (_, i) => `${root.slice(0, 20)}-${String(i).padStart(2, '0')}`
  );
  await database
    .insertInto('nodes')
    .values(
      ids.map((id) => ({
        id,
        root_id: root,
        workspace_id: f.workspace.id,
        revision: '1',
        attributes: JSON.stringify({
          type: 'record',
          parentId: db,
          databaseId: db,
          name: 'Same title',
          fields: {},
        }),
        created_at: new Date(),
        created_by: f.member.id,
      }))
    )
    .execute();
  const pageIds = ids.map((id) => `page-${id}`);
  await database
    .insertInto('nodes')
    .values(
      pageIds.map((id) => ({
        id,
        root_id: root,
        workspace_id: f.workspace.id,
        revision: '1',
        attributes: JSON.stringify({
          type: 'page',
          parentId: root,
          name: 'Same title',
        }),
        created_at: new Date(),
        created_by: f.member.id,
      }))
    )
    .execute();
  await database
    .insertInto('page_shares')
    .values(
      pageIds.map((page_id) => ({
        viewer_id: f.member.id,
        page_id,
      }))
    )
    .execute();

  for (const [url, expectedIds] of [
    ['', [root, ...pageIds].sort()],
    [`/${db}/children`, ids],
  ] as const) {
    const first = await f.get(url);
    expect(first.statusCode).toBe(200);
    const firstPage = first.json();
    expect(firstPage.items.map(({ id }: { id: string }) => id)).toEqual(
      expectedIds.slice(0, 40)
    );
    expect(firstPage.nextCursor).toBe(expectedIds[39]);
    const next = await f.get(`${url}?cursor=${firstPage.nextCursor}`);
    expect(next.statusCode).toBe(200);
    const nextPage = next.json();
    expect(nextPage.items.map(({ id }: { id: string }) => id)).toEqual(
      expectedIds.slice(40)
    );
    expect(nextPage.nextCursor).toBeNull();
  }
  expect((await f.get('?cursor=%25')).statusCode).toBe(400);
});

it('can seek by workspace, live parent, and cursor on the composite index', async () => {
  const lines = await database.transaction().execute(async (trx) => {
    // Prove index eligibility irrespective of the fixture's small table size.
    await sql`set local enable_seqscan = off`.execute(trx);
    await sql`set local enable_bitmapscan = off`.execute(trx);
    return browseChildrenQuery(
      trx,
      'workspace',
      'parent',
      'database',
      'space',
      'cursor'
    ).explain<{ 'QUERY PLAN': string }>('text');
  });
  const plan = lines.map((line) => line['QUERY PLAN']).join('\n');
  expect(plan).toContain('Index Scan using nodes_workspace_parent_idx');
  const indexCondition = plan
    .split('\n')
    .find((line) => line.includes('Index Cond:'));
  expect(indexCondition).toMatch(/workspace_id.*=.*'workspace'/);
  expect(indexCondition).toMatch(/parent_id.*=.*'parent'/);
  expect(indexCondition).toMatch(/\bid\b.*>.*'cursor'/);
  expect(plan).not.toMatch(/\bSort\b/);
});
