import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { sql } from 'kysely';
import { afterAll, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import {
  boardColumnOrderKey,
  generateId,
  IdType,
  type DatabaseViewAttributes,
  type Message,
  type NodeAttributes,
  type RichTextContent,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  browseChildrenQuery,
  browseRootsQuery,
  browseViewsQuery,
} from '@colanode/server/lib/browse';
import { createDocument } from '@colanode/server/lib/documents';
import * as nodeService from '@colanode/server/lib/nodes';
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
    putNode,
    grant,
    account,
    device,
  };
};

it('creates children directly, confirms retries and enforces current parent access', async () => {
  const f = await fixture();
  const foreign = await fixture();
  const space = generateId(IdType.Space);
  const page = generateId(IdType.Page);
  const databaseId = generateId(IdType.Database);
  const publication = generateId(IdType.Page);
  const shared = generateId(IdType.Page);
  const otherSpace = generateId(IdType.Space);
  const outsideSpace = generateId(IdType.Space);

  const spaceAttributes = (role: 'editor' | 'collaborator' | 'viewer') => ({
    type: 'space' as const,
    name: 'Authoring Space',
    visibility: 'private' as const,
    collaborators: { [f.member.id]: role },
  });
  await f.putNode(space, space, spaceAttributes('editor'));
  await f.putNode(otherSpace, otherSpace, {
    ...spaceAttributes('viewer'),
    collaborators: {},
  });
  await foreign.putNode(outsideSpace, outsideSpace, {
    ...spaceAttributes('editor'),
    collaborators: { [foreign.member.id]: 'admin' },
  });
  await f.putNode(page, space, {
    type: 'page',
    parentId: space,
    name: 'Parent',
  });
  await f.putNode(shared, otherSpace, {
    type: 'page',
    parentId: otherSpace,
    name: 'Shared',
  });
  await f.grant(shared);
  await f.putNode(databaseId, space, {
    type: 'database',
    parentId: page,
    name: 'Tasks',
    fields: {},
  });
  await f.putNode(publication, space, {
    type: 'page',
    parentId: space,
    name: 'Published',
    publicationId: generateId(IdType.Version),
  });

  const request = (kind: 'page' | 'record', name: string) => ({
    kind,
    name,
    nodeId: generateId(kind === 'page' ? IdType.Page : IdType.Record),
  });
  const add = (parentId: string, payload: ReturnType<typeof request>) =>
    app.inject({
      method: 'POST',
      url: f.prefix + '/' + parentId + '/children',
      headers: f.headers,
      payload,
    });
  const setRole = (role: 'editor' | 'collaborator' | 'viewer') =>
    database
      .updateTable('nodes')
      .set({ attributes: JSON.stringify(spaceAttributes(role)) })
      .where('id', '=', space)
      .execute();

  expect((await f.get('/' + page)).json().createChild).toBe('page');
  expect((await f.get('/' + databaseId)).json().createChild).toBe('record');
  expect((await f.get('/' + shared)).json().createChild).toBeUndefined();
  expect((await f.get('/' + publication)).json().createChild).toBeUndefined();
  const child = request('page', 'New child page');
  const both = await Promise.all([add(page, child), add(page, child)]);
  for (const response of both) {
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ nodeId: child.nodeId });
  }
  expect((await f.get('/' + page + '/children')).json().items).toContainEqual({
    id: child.nodeId,
    kind: 'page',
    name: child.name,
  });
  expect(
    await database
      .selectFrom('node_updates')
      .select('node_id')
      .where('node_id', '=', child.nodeId)
      .execute()
  ).toEqual([{ node_id: child.nodeId }]);
  expect(
    (await add(page, { ...child, name: 'Different title' })).statusCode
  ).toBe(409);
  expect((await add(databaseId, child)).statusCode).toBe(404);
  expect(
    (await add(page, { ...child, nodeId: generateId(IdType.Record) }))
      .statusCode
  ).toBe(400);
  const refused = request('page', 'Must stay absent');
  expect((await add(shared, refused)).statusCode).toBe(404);
  expect((await add(publication, refused)).statusCode).toBe(404);
  expect((await add(outsideSpace, refused)).statusCode).toBe(404);

  await setRole('collaborator');
  expect((await f.get('/' + page)).json().createChild).toBeUndefined();
  expect((await add(page, refused)).statusCode).toBe(404);
  const record = request('record', 'New record');
  expect((await add(databaseId, record)).statusCode).toBe(200);
  expect((await f.get('/' + record.nodeId)).json()).toMatchObject({
    id: record.nodeId,
    name: record.name,
    kind: 'record',
    canEdit: true,
  });
  const storedRecord = await database
    .selectFrom('nodes')
    .select(['parent_id', 'root_id', 'attributes'])
    .where('id', '=', record.nodeId)
    .executeTakeFirstOrThrow();
  expect(storedRecord).toMatchObject({
    parent_id: databaseId,
    root_id: space,
    attributes: { databaseId, fields: {} },
  });

  const create = nodeService.createNode;
  const spy = vi
    .spyOn(nodeService, 'createNode')
    .mockImplementationOnce(async (input) => {
      await setRole('viewer');
      return create(input);
    });
  const afterRevocation = request('record', 'Creation raced with revocation');
  try {
    expect((await add(databaseId, afterRevocation)).statusCode).toBe(404);
    expect(spy).toHaveBeenCalledOnce();
  } finally {
    spy.mockRestore();
  }
  expect((await add(databaseId, record)).statusCode).toBe(404);
  expect(
    await database
      .selectFrom('nodes')
      .select('id')
      .where('id', 'in', [refused.nodeId, afterRevocation.nodeId])
      .execute()
  ).toEqual([]);
});

it('saves only the opened editable document and rejects stale or revoked saves', async () => {
  const f = await fixture();
  const space = generateId(IdType.Space);
  const page = generateId(IdType.Page);
  const databaseId = generateId(IdType.Database);
  const record = generateId(IdType.Record);
  const textId = generateId(IdType.Block);
  const file = generateId(IdType.File);
  const spaceAttributes = {
    type: 'space' as const,
    name: 'Editable Space',
    visibility: 'private' as const,
    collaborators: { [f.member.id]: 'editor' as const },
  };
  await f.putNode(space, space, spaceAttributes);
  await f.putNode(page, space, {
    type: 'page',
    parentId: space,
    name: 'Editable page',
  });
  await f.putNode(databaseId, space, {
    type: 'database',
    parentId: page,
    name: 'Editable database',
    fields: {},
  });
  await f.putNode(record, space, {
    type: 'record',
    parentId: databaseId,
    databaseId,
    fields: {},
  });
  const text = (parentId: string, value: string): RichTextContent => ({
    type: 'rich_text',
    blocks: {
      [textId]: {
        id: textId,
        parentId,
        index: 'a0',
        type: 'paragraph',
        content: [{ type: 'text', text: value }],
      },
    },
  });
  const original = text(page, 'Original title-independent body');
  original.blocks[file] = {
    id: file,
    parentId: page,
    index: 'a1',
    type: 'file',
  };
  expect(
    await createDocument({
      nodeId: page,
      workspaceId: f.workspace.id,
      userId: f.member.id,
      content: original,
    })
  ).toBeTruthy();
  const readBody = (id: string) =>
    app.inject({
      url: `/client/v1/workspaces/${f.workspace.id}/bodies/${id}/snapshot?view=content`,
      headers: f.headers,
    });
  const save = (
    id: string,
    revision: string | null,
    value: string,
    operationId = randomUUID()
  ) =>
    app.inject({
      method: 'PATCH',
      url: f.prefix + '/' + id + '/body',
      headers: f.headers,
      payload: { operationId, revision, content: text(id, value) },
    });
  expect((await f.get('/' + page)).json()).toMatchObject({ canEdit: true });
  expect((await f.get('/' + record)).json()).toMatchObject({ canEdit: true });
  const before = (await readBody(page)).json();
  const recordOperation = randomUUID();
  const [recordSave, replay] = await Promise.all([
    save(record, null, 'Record body', recordOperation),
    save(record, null, 'Record body', recordOperation),
  ]);
  expect([recordSave.statusCode, replay.statusCode]).toEqual([200, 200]);
  expect(replay.json()).toEqual(recordSave.json());
  expect((await readBody(record)).json().content).toEqual(
    text(record, 'Record body')
  );
  const recordUpdateIds = await database
    .selectFrom('document_updates')
    .select('id')
    .where('document_id', '=', record)
    .execute();
  expect(recordUpdateIds).toHaveLength(1);
  const unchangedOperation = randomUUID();
  const unchanged = await save(
    record,
    recordSave.json().revision,
    'Record body',
    unchangedOperation
  );
  expect(unchanged.statusCode).toBe(200);
  expect(unchanged.json()).toEqual(recordSave.json());
  expect(
    await database
      .selectFrom('document_updates')
      .select('id')
      .where('document_id', '=', record)
      .execute()
  ).toEqual(recordUpdateIds);
  expect(
    (
      await save(
        record,
        recordSave.json().revision,
        'Changed request',
        recordOperation
      )
    ).statusCode
  ).toBe(409);
  expect(
    (await save(page, before.revision, 'Other document', recordOperation))
      .statusCode
  ).toBe(409);
  expect(
    (await save(record, recordSave.json().revision, 'Newer record version'))
      .statusCode
  ).toBe(200);
  expect(
    (await save(record, null, 'Record body', recordOperation)).json()
  ).toEqual(recordSave.json());
  const unchangedReplay = await save(
    record,
    recordSave.json().revision,
    'Record body',
    unchangedOperation
  );
  expect(unchangedReplay.statusCode).toBe(200);
  expect(unchangedReplay.json()).toEqual(unchanged.json());
  expect((await readBody(record)).json().content).toEqual(
    text(record, 'Newer record version')
  );

  const operationIds = [randomUUID(), randomUUID()];
  const versions = ['First writer', 'Second writer'];
  const edits = await Promise.all([
    save(page, before.revision, versions[0]!, operationIds[0]),
    save(page, before.revision, versions[1]!, operationIds[1]),
  ]);
  expect(edits.map((result) => result.statusCode).sort()).toEqual([200, 409]);
  const winner = edits.findIndex((result) => result.statusCode === 200);
  const current = (await readBody(page)).json();
  expect(current.content.blocks[textId]).toEqual(
    text(page, winner === 0 ? 'First writer' : 'Second writer').blocks[textId]
  );
  expect(current.content.blocks[file]).toEqual(original.blocks[file]);
  expect(current.revision).toBe(edits[winner]!.json().revision);

  await database
    .updateTable('nodes')
    .set({ root_id: generateId(IdType.Space) })
    .where('id', '=', page)
    .execute();
  expect((await f.get('/' + page)).json().canEdit).toBeUndefined();
  expect((await save(page, current.revision, 'Move pending')).statusCode).toBe(
    404
  );
  await database
    .updateTable('nodes')
    .set({ root_id: space })
    .where('id', '=', page)
    .execute();

  await database
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify({
        ...spaceAttributes,
        collaborators: { [f.member.id]: 'viewer' },
      }),
    })
    .where('id', '=', space)
    .execute();
  expect((await f.get('/' + page)).json().canEdit).toBeUndefined();
  expect((await save(page, current.revision, 'Denied')).statusCode).toBe(404);
  const deniedReplay = await save(
    page,
    before.revision,
    versions[winner]!,
    operationIds[winner]
  );
  expect(deniedReplay.statusCode).toBe(404);
  expect(deniedReplay.json().revision).toBeUndefined();
  expect((await readBody(page)).json()).toEqual(current);
});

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

it('can seek the requested Workspace, parent, and ID without scanning unrelated records', async () => {
  const plans = await database.transaction().execute(async (trx) => {
    // Prove index eligibility irrespective of the fixture's small table size.
    await sql`set local enable_seqscan = off`.execute(trx);
    await sql`set local enable_bitmapscan = off`.execute(trx);
    const structural = browseChildrenQuery(
      trx,
      'workspace',
      'parent',
      'folder',
      'space',
      'cursor'
    );
    const records = browseChildrenQuery(
      trx,
      'workspace',
      'parent',
      'database',
      'space',
      'cursor'
    );
    const views = browseViewsQuery(trx, 'workspace', 'parent', 'cursor');
    const roots = browseRootsQuery(
      trx,
      {
        workspaceId: 'workspace',
        userId: 'viewer',
        spaceGrants: new Set(),
        pageGrants: new Set(),
      },
      'cursor'
    );
    const explain = async (
      query: typeof structural | typeof views | typeof roots
    ) =>
      (await query.explain<{ 'QUERY PLAN': string }>('text'))
        .map((line) => line['QUERY PLAN'])
        .join('\n');
    return {
      structural: await explain(structural),
      records: await explain(records),
      views: await explain(views),
      roots: await explain(roots),
    };
  });
  for (const plan of [plans.structural, plans.records, plans.views]) {
    expect(plan).toMatch(/Index Cond:.*workspace_id.*parent_id.*id.*>.*cursor/);
  }
  for (const plan of [plans.records, plans.views]) {
    expect(plan).toContain('nodes_browse_records_views_idx');
    expect(plan).toMatch(/Index Cond:.*type.*id.*>.*cursor/);
  }
  expect(plans.structural).toContain('nodes_browse_children_idx');
  expect(plans.roots).toContain('nodes_browse_children_idx');
  expect(plans.roots).toMatch(/Index Cond:.*workspace_id.*parent_id IS NULL/);
  expect(plans.roots).toContain('page_shares_viewer_idx');
});

const savedTableFixture = async () => {
  const f = await fixture();
  const spaceId = generateId(IdType.Space);
  const pageId = generateId(IdType.Page);
  const dbId = generateId(IdType.Database);
  const viewId = generateId(IdType.DatabaseView);
  await f.putNode(spaceId, spaceId, {
    type: 'space',
    name: 'Private source',
    visibility: 'private',
    collaborators: {},
  });
  await f.putNode(pageId, spaceId, {
    type: 'page',
    name: 'Shared table parent',
    parentId: spaceId,
  });
  await f.putNode(dbId, spaceId, {
    type: 'database',
    name: 'Demo database',
    parentId: pageId,
    nameField: { name: 'Task' },
    fields: {
      priority: {
        id: 'priority',
        name: 'Priority',
        type: 'number',
        index: 'a0',
      },
      note: { id: 'note', name: 'Note', type: 'text', index: 'a1' },
      hidden: {
        id: 'hidden',
        name: 'Hidden reference',
        type: 'relation',
        index: 'a2',
        databaseId: 'foreign-source',
      },
    },
  });
  const view = {
    type: 'database_view',
    layout: 'table',
    name: 'Saved table',
    index: 'a0',
    parentId: dbId,
    nameWidth: 320,
    fields: {
      priority: { id: 'priority', index: 'a2', width: 120 },
      hidden: { id: 'hidden', display: false },
    },
  } as const;
  await f.putNode(viewId, spaceId, view);
  return {
    ...f,
    spaceId,
    pageId,
    dbId,
    viewId,
    view,
    suffix: `/${dbId}/views/${viewId}/rows`,
  };
};

it('reads only the requested saved board column and binds its cursor to the group and view', async () => {
  const f = await savedTableFixture();
  const foreign = await fixture();
  const viewId = generateId(IdType.DatabaseView);
  const rowIds = Array.from({ length: 25 }, () => generateId(IdType.Record));
  const archivedId = rowIds[24]!;
  const options = Object.fromEntries(
    [
      'active',
      'review',
      ...Array.from({ length: 12 }, (_, i) => 'other' + i),
    ].map((id, i) => [
      id,
      { id, name: id, color: 'gray', index: 'a' + String(i).padStart(2, '0') },
    ])
  );
  await database
    .updateTable('nodes')
    .set({
      attributes: sql`jsonb_set(attributes, '{fields,status}', ${JSON.stringify(
        {
          id: 'status',
          name: 'Status',
          index: 'a4',
          type: 'multi_select',
          options,
        }
      )}::jsonb)`,
    })
    .where('id', '=', f.dbId)
    .execute();
  const view: DatabaseViewAttributes = {
    ...f.view,
    layout: 'board',
    groupBy: 'status',
    filters: {
      live: {
        id: 'live',
        type: 'field',
        fieldId: 'priority',
        operator: 'is_less_than',
        value: 24,
      },
    },
    sorts: {
      priority: { id: 'priority', fieldId: 'priority', direction: 'desc' },
    },
    boardCardOrder: { [boardColumnOrderKey('status', 'active')]: [rowIds[1]!] },
  };
  await f.putNode(viewId, f.spaceId, view);
  await database
    .insertInto('nodes')
    .values(
      rowIds.map((id, i) => ({
        id,
        workspace_id: f.workspace.id,
        root_id: f.spaceId,
        revision: '1',
        created_at: new Date(),
        created_by: f.member.id,
        attributes: JSON.stringify({
          type: 'record',
          parentId: f.dbId,
          databaseId: f.dbId,
          name: 'Card ' + i,
          fields: {
            priority: { type: 'number', value: i },
            status: {
              type: 'string_array',
              value: i === 0 ? [] : i === 2 ? ['active', 'review'] : ['active'],
            },
            hidden: { type: 'string_array', value: ['hidden-canary'] },
          },
        }),
      }))
    )
    .execute();

  const route = `/${f.dbId}/views/${viewId}/board`;
  expect((await f.get(route)).statusCode).toBe(404);
  await f.grant(f.pageId);
  expect((await foreign.get(route)).statusCode).toBe(404);
  const board = await f.get(route);
  expect(board.statusCode, board.body.slice(0, 400)).toBe(200);
  const { version, columns, nextCursor } = board.json();
  expect(columns).toHaveLength(12);
  expect(columns.slice(0, 2)).toEqual([
    { id: 'active', name: 'active' },
    { id: 'review', name: 'review' },
  ]);
  const nextColumns = await f.get(route + '?cursor=' + nextCursor);
  expect(nextColumns.json().columns.at(-1)).toEqual({
    id: null,
    name: 'No Status',
  });

  const rows = (column: string, cursor?: string) =>
    f.get(
      route +
        '/rows?' +
        new URLSearchParams({
          version,
          column,
          ...(cursor ? { cursor } : {}),
        })
    );
  const active = await rows('active');
  expect(active.statusCode, active.body.slice(0, 400)).toBe(200);
  expect(active.headers['cache-control']).toBe('private, no-store');
  expect(active.body).not.toContain('hidden-canary');
  expect(active.body).not.toContain(archivedId);
  const first = active.json();
  expect(first.rows).toHaveLength(20);
  expect(first.rows[0].id).toBe(rowIds[1]);
  expect(first.rows[1].id).toBe(rowIds[23]);
  const second = await rows('active', first.nextCursor);
  expect(second.statusCode).toBe(200);
  expect(second.json().rows.map((row: { id: string }) => row.id)).toEqual([
    rowIds[4],
    rowIds[3],
    rowIds[2],
  ]);
  expect(second.json().nextCursor).toBeNull();
  expect(
    (await rows('review')).json().rows.map((row: { id: string }) => row.id)
  ).toEqual([rowIds[2]]);
  expect(
    (await rows('')).json().rows.map((row: { id: string }) => row.id)
  ).toEqual([rowIds[0]]);
  expect((await rows('review', first.nextCursor)).statusCode).toBe(409);

  await database
    .updateTable('nodes')
    .set({ revision: '2' })
    .where('id', '=', viewId)
    .execute();
  expect((await rows('active')).statusCode).toBe(409);
  expect((await f.get(route + '?cursor=' + nextCursor)).statusCode).toBe(409);
  await database
    .deleteFrom('page_shares')
    .where('page_id', '=', f.pageId)
    .execute();
  expect((await rows('active')).statusCode).toBe(404);
});

it('pages only owned rows and displayed cells of a saved table under live ACLs', async () => {
  const f = await savedTableFixture();
  const foreign = await fixture();
  const wrongDb = await f.putNode(generateId(IdType.Database), f.spaceId, {
    type: 'database',
    name: 'Other table',
    parentId: f.pageId,
    fields: {},
  });
  const wrongView = await f.putNode(
    generateId(IdType.DatabaseView),
    f.spaceId,
    {
      ...f.view,
      parentId: wrongDb,
      name: 'Other view',
    }
  );
  const rowPrefix = f.dbId.slice(0, 22);
  const ids = Array.from(
    { length: 81 },
    (_, index) => `${rowPrefix}-r${String(index).padStart(3, '0')}`
  );
  const timestamp = new Date();
  await database
    .insertInto('nodes')
    .values(
      ids.map((id, index) => ({
        id,
        workspace_id: f.workspace.id,
        root_id: f.spaceId,
        revision: '1',
        created_at: timestamp,
        created_by: f.member.id,
        attributes: JSON.stringify({
          type: 'record',
          parentId: f.dbId,
          databaseId: f.dbId,
          name: `Record ${index}`,
          fields: {
            priority: { type: 'number', value: index },
            note: {
              type: 'text',
              value: index === 80 ? 'x'.repeat(17_000) : 'Visible note',
            },
            hidden: {
              type: 'string_array',
              value: ['hidden-reference-token', 'x'.repeat(17_000)],
            },
          },
        }),
      }))
    )
    .execute();
  for (const [tag, parentId, databaseId] of [
    [`${rowPrefix}-a1`, f.dbId, wrongDb],
    [`${rowPrefix}-a2`, wrongDb, f.dbId],
  ] as const) {
    await f.putNode(tag, f.spaceId, {
      type: 'record',
      parentId,
      databaseId,
      name: 'Mismatched record',
      fields: {},
    });
  }

  expect(
    (await app.inject({ method: 'GET', url: f.prefix + f.suffix })).statusCode
  ).toBe(401);
  expect((await foreign.get(f.suffix)).statusCode).toBe(404);
  const denied = await f.get(f.suffix);
  expect(denied.statusCode).toBe(404);
  const viewList = `/${f.dbId}/views`;
  expect((await f.get(viewList)).statusCode).toBe(404);
  await f.grant(f.pageId);
  expect((await f.get(viewList)).json()).toEqual({
    items: [{ id: f.viewId, name: 'Saved table', layout: 'table' }],
    nextCursor: null,
  });
  const result = await f.get(f.suffix);
  expect(result.statusCode, result.body.slice(0, 300)).toBe(200);
  expect(result.headers['cache-control']).toBe('private, no-store');
  const { nameField, nameWidth, columns, rows, nextCursor } = result.json();
  expect({ nameField, nameWidth }).toEqual({
    nameField: 'Task',
    nameWidth: 320,
  });
  expect(
    columns.map(
      ({ field, width }: { field: { id: string }; width: number | null }) => [
        field.id,
        width,
      ]
    )
  ).toEqual([
    ['note', null],
    ['priority', 120],
  ]);
  expect(rows.map(({ id }: { id: string }) => id)).toEqual(ids.slice(0, 40));
  expect(rows[0]).toEqual({
    id: ids[0],
    name: 'Record 0',
    fields: {
      priority: { type: 'number', value: 0 },
      note: { type: 'text', value: 'Visible note' },
    },
  });
  const second = await f.get(`${f.suffix}?cursor=${nextCursor}`);
  expect(second.statusCode, second.body.slice(0, 250)).toBe(200);
  expect(second.json().rows.map(({ id }: { id: string }) => id)).toEqual(
    ids.slice(40, 80)
  );
  expect(
    (await f.get(`${f.suffix}?cursor=${second.json().nextCursor}`)).statusCode
  ).toBe(413);
  const filtered = await f.putNode(generateId(IdType.DatabaseView), f.spaceId, {
    ...f.view,
    name: 'Saved priority order',
    manualSort: true,
    manualRowOrder: [ids[2]!, ids[20]!],
    filters: {
      priority: {
        id: 'priority',
        type: 'field',
        fieldId: 'priority',
        operator: 'is_greater_than',
        value: 1,
      },
      bounded: {
        id: 'bounded',
        type: 'field',
        fieldId: 'priority',
        operator: 'is_less_than',
        value: 80,
      },
    },
    sorts: {
      priority: { id: 'priority', fieldId: 'priority', direction: 'desc' },
    },
  });
  const filteredPath = `/${f.dbId}/views/${filtered}/rows`;
  const sorted = await f.get(filteredPath);
  expect(sorted.statusCode, sorted.body.slice(0, 250)).toBe(200);
  const expected = [
    ids[2]!,
    ids[20]!,
    ...ids
      .slice(3, 80)
      .reverse()
      .filter((id) => id !== ids[20]),
  ];
  expect(sorted.json().rows.map(({ id }: { id: string }) => id)).toEqual(
    expected.slice(0, 40)
  );
  const sortedNext = await f.get(
    `${filteredPath}?cursor=${sorted.json().nextCursor}`
  );
  expect(sortedNext.statusCode, sortedNext.body.slice(0, 250)).toBe(200);
  expect(sortedNext.json().rows.map(({ id }: { id: string }) => id)).toEqual(
    expected.slice(40)
  );
  expect(sortedNext.json().nextCursor).toBeNull();
  expect(result.body).not.toMatch(
    /Hidden reference|foreign-source|hidden-reference-token|Mismatched record/
  );
  expect((await f.get(`/${f.dbId}/views/${wrongView}/rows`)).body).toBe(
    denied.body
  );
  expect((await f.get(`${f.suffix}?cursor=table-row-099`)).statusCode).toBe(
    400
  );
  await database
    .deleteFrom('page_shares')
    .where('page_id', '=', f.pageId)
    .execute();
  expect((await f.get(f.suffix)).body).toBe(denied.body);
  expect((await f.get(`${f.suffix}?cursor=${nextCursor}`)).statusCode).toBe(
    404
  );

  const groupId = generateId(IdType.Space);
  const membership = {
    group_id: groupId,
    workspace_id: f.workspace.id,
    created_by: f.member.id,
  };
  await database
    .insertInto('workspace_groups')
    .values({
      id: groupId,
      workspace_id: f.workspace.id,
      name: 'Table reader',
      created_by: f.member.id,
      updated_by: f.member.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_members')
    .values({ ...membership, user_id: f.member.id })
    .execute();
  await database
    .insertInto('workspace_group_grants')
    .values({ ...membership, target_id: f.pageId, role: 'viewer' })
    .execute();
  expect((await f.get(f.suffix)).json()).toEqual(result.json());
  await database
    .updateTable('nodes')
    .set({ revision: '2' })
    .where('id', '=', f.viewId)
    .execute();
  expect((await f.get(`${f.suffix}?cursor=${nextCursor}`)).statusCode).toBe(
    409
  );
  await database
    .deleteFrom('workspace_group_members')
    .where('group_id', '=', groupId)
    .execute();
  expect((await f.get(f.suffix)).body).toBe(denied.body);
});

it('rejects unsupported saved settings and oversized projected cells without falling back to a different view', async () => {
  const f = await savedTableFixture();
  await f.grant(f.pageId);
  expect((await f.get(f.suffix)).json()).toMatchObject({
    rows: [],
    nextCursor: null,
  });
  for (const change of [
    { layout: 'board' },
    {
      filters: {
        demo: {
          id: 'demo',
          type: 'field',
          fieldId: 'priority',
          operator: 'date_before',
          value: 2,
        },
      },
    },
    { sorts: { demo: { id: 'demo', fieldId: 'note', direction: 'asc' } } },
    { fields: {} },
  ] satisfies Partial<DatabaseViewAttributes>[]) {
    const viewId = await f.putNode(generateId(IdType.DatabaseView), f.spaceId, {
      ...f.view,
      ...change,
    });
    const response = await f.get(`/${f.dbId}/views/${viewId}/rows`);
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).not.toHaveProperty('rows');
  }

  await f.putNode(generateId(IdType.Record), f.spaceId, {
    type: 'record',
    parentId: f.dbId,
    databaseId: f.dbId,
    name: 'Large cell',
    fields: { note: { type: 'text', value: 'x'.repeat(17_000) } },
  });
  expect((await f.get(f.suffix)).statusCode).toBe(413);
});
