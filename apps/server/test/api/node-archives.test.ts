import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  MutationStatus,
  richTextContentSchema,
  type NodeAttributes,
  type SyncDocumentUpdatesInput,
  type SyncNodeUpdatesInput,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { refreshBodySearchBatch } from '@colanode/server/jobs/body-search-refresh';
import { createDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { createNode, updateNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';
import { NodeArchivesSynchronizer } from '@colanode/server/synchronizers/node-archives';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(async () => {
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await app.ready();
});
afterAll(() => app.close());

const setup = async () => {
  const account = await createAccount();
  const readerAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const admin = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const reader = await createUser({
    workspaceId: workspace.id,
    account: readerAccount,
    role: 'collaborator',
  });
  const [adminDevice, readerDevice] = [
    await createDevice({ accountId: account.id }),
    await createDevice({ accountId: readerAccount.id }),
  ];
  const scope = { workspaceId: workspace.id, userId: admin.id };
  const add = async (
    type: IdType,
    rootId: string | null,
    attributes: NodeAttributes
  ) => {
    const nodeId = generateId(type);
    expect(
      await createNode({
        ...scope,
        nodeId,
        rootId: rootId ?? nodeId,
        attributes,
      })
    ).toBe(true);
    return nodeId;
  };
  const space = await add(IdType.Space, null, {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: { [admin.id]: 'admin', [reader.id]: 'editor' },
  } as NodeAttributes);
  const page = (parentId: string, name: string) =>
    add(IdType.Page, space, { type: 'page', name, parentId });
  const live = await page(space, 'Live');
  const top = await page(space, 'Finished');
  const child = await page(top, 'Chapter');
  const grandchild = await page(child, 'Section');
  await createDocument({
    ...scope,
    nodeId: child,
    content: { type: 'rich_text', blocks: {} },
  });

  const post = (path: string, payload: object, token = adminDevice.token) =>
    app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}${path}`,
      headers: buildAuthHeader(token),
      payload,
    });
  const archive = async (nodeId: string, archived: boolean) => {
    const response = await post('/node-archives/apply', { nodeId, archived });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().status as string;
  };
  const user = {
    userId: reader.id,
    workspaceId: workspace.id,
    accountId: readerAccount.id,
    deviceId: readerDevice.device.id,
  };
  /** Reads a stream to its end, as a device does. */
  const drain = async <T extends { cursor: string }>(
    read: (cursor: string) => Promise<{ items: T[] } | null>,
    cursor: string
  ) => {
    const items: T[] = [];
    for (;;) {
      const output = await read(items.at(-1)?.cursor ?? cursor);
      if (!output) return items;
      items.push(...output.items);
    }
  };
  const nodes = async (cursor = '0', archives?: true) => {
    const input: SyncNodeUpdatesInput = {
      type: 'node.updates',
      rootId: space,
      archives,
    };
    const items = await drain(
      (at) => new NodeUpdatesSynchronizer('n', user, input, at).fetchData(),
      cursor
    );
    return {
      ids: [...new Set(items.map((item) => item.data.nodeId))],
      cursor: items.at(-1)?.cursor ?? cursor,
    };
  };
  const documents = async (cursor = '0', archives?: true) => {
    const input: SyncDocumentUpdatesInput = {
      type: 'document.updates',
      rootId: space,
      archives,
    };
    const items = await drain(
      (at) => new DocumentUpdateSynchronizer('d', user, input, at).fetchData(),
      cursor
    );
    return items.map((item) => item.data.documentId);
  };
  const archives = async (cursor = '0') =>
    (
      await drain(
        (at) =>
          new NodeArchivesSynchronizer(
            'a',
            user,
            { type: 'node.archives', rootId: space },
            at
          ).fetchData(),
        cursor
      )
    ).map((item) => item.data);
  return {
    add,
    archive,
    archives,
    child,
    documents,
    grandchild,
    live,
    nodes,
    page,
    post,
    readerToken: readerDevice.token,
    scope,
    space,
    token: adminDevice.token,
    top,
    adminId: admin.id,
  };
};

it('leaves out what is archived, but not the archived item itself', async () => {
  const f = await setup();
  expect(await f.archive(f.top, true)).toBe('applied');
  expect(await f.archive(f.top, true)).toBe('unchanged');

  expect((await f.nodes('0', true)).ids).toEqual([f.space, f.live, f.top]);
  expect(await f.documents('0', true)).toEqual([]);
  expect(await f.archives()).toMatchObject([
    { nodeId: f.top, archivedBy: f.adminId, archivedAt: expect.any(String) },
  ]);
  // A device that does not know archives loses nothing.
  expect((await f.nodes()).ids).toEqual(
    expect.arrayContaining([f.child, f.grandchild])
  );
  expect(await f.documents()).toEqual([f.child]);
});

it('brings everything back to a device that has read past it', async () => {
  const f = await setup();
  await f.archive(f.top, true);
  // Written meanwhile by a device from before archives.
  expect(
    await updateNode({
      nodeId: f.child,
      userId: f.scope.userId,
      workspaceId: f.scope.workspaceId,
      updater: (attributes) => ({ ...attributes, name: 'Changed' }),
    } as Parameters<typeof updateNode>[0])
  ).toBeTruthy();
  const later = await f.page(f.live, 'Later');
  const { cursor, ids } = await f.nodes('0', true);
  expect(ids).toContain(later);
  expect(ids).not.toContain(f.child);

  expect(await f.archive(f.top, false)).toBe('applied');
  const back = await f.nodes(cursor, true);
  expect(new Set(back.ids)).toEqual(new Set([f.child, f.grandchild]));
  expect(await f.documents('0', true)).toEqual([f.child]);
  expect(await f.archives()).toMatchObject([
    { nodeId: f.top, archivedAt: null },
  ]);
  // The rows agree with their history, so the next edit is accepted.
  const row = await database
    .selectFrom('nodes')
    .select(['revision', 'attributes'])
    .where('id', '=', f.child)
    .executeTakeFirstOrThrow();
  const last = await database
    .selectFrom('node_updates')
    .select((eb) => eb.fn.max('revision').as('revision'))
    .where('node_id', '=', f.child)
    .executeTakeFirstOrThrow();
  expect(row.revision).toBe(last.revision);
  expect(row.attributes).toMatchObject({ name: 'Changed' });
});

it('keeps an archive inside a restored one', async () => {
  const f = await setup();
  await f.archive(f.child, true);
  await f.archive(f.top, true);
  await f.archive(f.top, false);
  expect((await f.nodes('0', true)).ids).toEqual(
    expect.arrayContaining([f.top, f.child])
  );
  expect((await f.nodes('0', true)).ids).not.toContain(f.grandchild);
});

it('archives a whole Space', async () => {
  const f = await setup();
  await f.archive(f.space, true);
  expect((await f.nodes('0', true)).ids).toEqual([f.space]);
  await f.archive(f.space, false);
  expect((await f.nodes('0', true)).ids).toHaveLength(5);
});

it('is for those who manage the Space', async () => {
  const f = await setup();
  for (const [path, body] of [
    ['/node-archives/apply', { nodeId: f.top, archived: true }],
    ['/node-archives/preview', { nodeId: f.top }],
  ] as const)
    expect((await f.post(path, body, f.readerToken)).statusCode).toBe(403);
  const unknown = { nodeId: generateId(IdType.Page), archived: true };
  expect((await f.post('/node-archives/apply', unknown)).statusCode).toBe(403);
  expect(await f.archives()).toEqual([]);
  const preview = await f.post('/node-archives/preview', { nodeId: f.top });
  expect(preview.json()).toEqual({ itemCount: 2 });
});

it('tells the devices that are connected', async () => {
  const f = await setup();
  const events: unknown[] = [];
  const id = eventBus.subscribe((event) => events.push(event));
  await f.archive(f.top, true);
  await vi.waitFor(() =>
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'node.archived', nodeId: f.top })
    )
  );
  eventBus.unsubscribe(id);
});

it('hands over what an archived page holds to whoever may read it', async () => {
  const f = await setup();
  await f.archive(f.top, true);
  const ask = async (token?: string) =>
    (
      await f.post('/file-ahead', { by: 'children', ids: [f.top] }, token)
    ).json().nodes as { id: string }[];
  expect((await ask(f.readerToken)).map((node) => node.id)).toEqual([f.child]);
  const stranger = await createAccount();
  await createUser({
    workspaceId: f.scope.workspaceId,
    account: stranger,
    role: 'collaborator',
  });
  const { token } = await createDevice({ accountId: stranger.id });
  expect(await ask(token)).toEqual([]);
});

it('leaves archives out of what people and agents find, unless asked', async () => {
  const f = await setup();
  const plan = await f.page(f.child, 'Nebula plan');
  await createDocument({
    ...f.scope,
    nodeId: plan,
    content: { type: 'rich_text', blocks: {} },
  });
  await refreshBodySearchBatch();
  await f.archive(f.top, true);

  const find = async (archived?: true) =>
    (await f.post('/bodies/search', { q: 'Nebula', archived })).json()
      .results as object[];
  expect(await find()).toEqual([]);
  expect(await find(true)).toMatchObject([{ id: plan, archived: true }]);

  const key = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/agent-keys',
    headers: buildAuthHeader(f.token),
    payload: {
      workspaceId: f.scope.workspaceId,
      name: 'archive test',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [f.space]: 'read' },
    },
  });
  expect(key.statusCode, key.body).toBe(201);
  const headers = buildAuthHeader(key.json().token);
  const base = `/agent/v1/workspaces/${f.scope.workspaceId}`;
  const search = async (payload: object) =>
    (
      await app.inject({
        method: 'POST',
        url: `${base}/search`,
        headers,
        payload: { q: 'Nebula', ...payload },
      })
    ).json().items;
  expect(await search({})).toEqual([]);
  expect(await search({ includeArchived: true })).toMatchObject([{ id: plan }]);
  const children = async (path: string) =>
    (await app.inject({ url: `${base}/nodes/${path}`, headers }))
      .json()
      .items.map((item: { id: string }) => item.id);
  expect(await children(`${f.space}/children`)).toEqual([f.live]);
  expect(await children(`${f.space}/children?includeArchived=true`)).toEqual([
    f.live,
    f.top,
  ]);
  // Who asks for an archived page by its id also sees what it holds.
  expect(await children(`${f.top}/children`)).toEqual([f.child]);
});

it('refuses what an agent writes to an archive, and says why', async () => {
  const f = await setup();
  const key = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/agent-keys',
    headers: buildAuthHeader(f.token),
    payload: {
      workspaceId: f.scope.workspaceId,
      name: 'archive test',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [f.space]: 'write' },
    },
  });
  expect(key.statusCode, key.body).toBe(201);
  const headers = buildAuthHeader(key.json().token);
  const base = `/agent/v1/workspaces/${f.scope.workspaceId}`;
  const send = (
    method: 'POST' | 'PATCH',
    path: string,
    payload?: object,
    extra: Record<string, string> = {}
  ) =>
    app.inject({
      method,
      url: base + path,
      headers: { ...headers, ...extra },
      payload,
    });
  const read = async (nodeId: string) =>
    app.inject({ url: `${base}/nodes/${nodeId}`, headers });
  const newFile = { name: 'plan.png', mimeType: 'image/png', size: 4 };
  const file = (await send('POST', `/nodes/${f.child}/files`, newFile)).json()
    .id as string;
  const upload = () =>
    send('POST', `/files/${file}/tus`, undefined, {
      'Tus-Resumable': '1.0.0',
      'Upload-Length': '4',
    });
  const count = async () =>
    (
      await database
        .selectFrom('nodes')
        .select('id')
        .where('root_id', '=', f.space)
        .execute()
    ).length;
  const readRevision = async () =>
    (
      await database
        .selectFrom('documents')
        .select('revision')
        .where('id', '=', f.child)
        .executeTakeFirstOrThrow()
    ).revision;
  const revision = await readRevision();
  const append = (nodeId: string, expectedRevision: string | null) =>
    send('POST', `/nodes/${nodeId}/body/append`, {
      expectedRevision,
      text: 'Hello',
    });

  await f.archive(f.top, true);
  const before = await count();
  const refused = [
    await append(f.child, revision),
    await send('POST', `/nodes/${f.top}/children`, {
      type: 'page',
      name: 'New',
    }),
    await send('POST', `/nodes/${f.grandchild}/files`, newFile),
    await upload(),
    await send('PATCH', `/nodes/${f.top}/name`, {
      name: 'Renamed',
      expectedRevision: '1',
    }),
    await send('POST', `/nodes/${f.child}/body/blocks`, {
      expectedRevision: revision,
      after: 'end',
      blocks: [{ type: 'paragraph', text: 'Hello' }],
    }),
    await send('POST', `/nodes/${f.child}/databases`, { name: 'Jobs' }),
  ];
  for (const response of refused) {
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({
      message: expect.stringContaining('This is archived. Restore it'),
    });
  }
  expect(await count()).toBe(before);
  expect((await read(f.child)).statusCode).toBe(200);
  expect((await append(f.live, null)).statusCode).toBe(200);

  await f.archive(f.top, false);
  // Restoring renews the revisions, so an agent has to read again.
  const written = await append(f.child, await readRevision());
  expect(written.statusCode, written.body).toBe(200);
  const started = await upload();
  expect(started.statusCode, started.body).toBe(201);
});

it('says nothing of an archive to an agent that may not write there', async () => {
  const f = await setup();
  const key = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/agent-keys',
    headers: buildAuthHeader(f.token),
    payload: {
      workspaceId: f.scope.workspaceId,
      name: 'read only',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [f.space]: 'read' },
    },
  });
  await f.archive(f.top, true);
  const response = await app.inject({
    method: 'POST',
    url: `/agent/v1/workspaces/${f.scope.workspaceId}/nodes/${f.child}/body/append`,
    headers: buildAuthHeader(key.json().token),
    payload: { expectedRevision: null, text: 'Hello' },
  });
  expect(response.statusCode, response.body).toBe(403);
});

it('keeps what a person writes to an archive', async () => {
  const f = await setup();
  await f.archive(f.top, true);
  const blockId = generateId(IdType.Block);
  const delta = new YDoc().update(richTextContentSchema, {
    type: 'rich_text',
    blocks: {
      [blockId]: {
        id: blockId,
        parentId: f.grandchild,
        index: 'a0',
        type: 'paragraph',
        content: [{ type: 'text', text: 'Typed offline' }],
      },
    },
  });
  const createdAt = new Date().toISOString();
  const response = await f.post('/mutations', {
    mutations: [
      {
        id: generateId(IdType.Mutation),
        createdAt,
        type: 'document.update',
        data: {
          documentId: f.grandchild,
          updateId: generateId(IdType.Update),
          createdAt,
          data: encodeState(delta!),
        },
      },
    ],
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().results[0].status).toBe(MutationStatus.OK);
  const { content } = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', f.grandchild)
    .executeTakeFirstOrThrow();
  expect(JSON.stringify(content)).toContain('Typed offline');
});

it('moves nothing into, out of or with an archive', async () => {
  const f = await setup();
  await f.archive(f.child, true);
  const preview = async (nodeId: string, from: string, parentId: string) =>
    (
      await f.post('/space-moves/preview', {
        nodeId,
        originalParentId: from,
        parentId,
      })
    ).json();
  const blocked = { status: 'blocked', reason: 'archived' };
  expect(await preview(f.live, f.space, f.child)).toEqual(blocked);
  expect(await preview(f.grandchild, f.child, f.live)).toEqual(blocked);
  expect(await preview(f.top, f.space, f.live)).toEqual(blocked);
  await f.archive(f.child, false);
  expect(await preview(f.top, f.space, f.live)).toMatchObject({
    status: 'ready',
  });
});
