import { EventEmitter } from 'node:events';

import { sql } from 'kysely';
import { afterAll, expect, it } from 'vitest';
import type { WebSocket } from 'ws';

import {
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  type NodeAttributes,
  type SynchronizerInputMessage,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { refreshBodySearchBatch } from '@colanode/server/jobs/body-search-refresh';
import { chatPolicyAllowsNode } from '@colanode/server/lib/chat-policy';
import { config } from '@colanode/server/lib/config';
import { chatConfigSchema } from '@colanode/server/lib/config/chat';
import { createDocument } from '@colanode/server/lib/documents';
import { canSyncRoot } from '@colanode/server/lib/groups';
import { createNode } from '@colanode/server/lib/nodes';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import { RecordActivitySynchronizer } from '@colanode/server/synchronizers/record-activity';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

it('defaults chat on and accepts only a boolean override', () => {
  expect(chatConfigSchema.parse(undefined)).toEqual({ enabled: true });
  expect(chatConfigSchema.parse({ enabled: false })).toEqual({
    enabled: false,
  });
  expect(chatConfigSchema.safeParse({ enabled: 'false' }).success).toBe(false);
});

it('keeps regular Space sync and writes working behind a full batch of hidden chats', async () => {
  const account = await createAccount();
  const { id: workspaceId } = await createWorkspace({ createdBy: account.id });
  const owner = await createUser({ account, workspaceId, role: 'owner' });
  const { token, device } = await createDevice({ accountId: account.id });
  const space = await createSpaceNode({ workspaceId, userId: owner.id });
  const channel = generateId(IdType.Channel);
  const chat = generateId(IdType.Chat);
  const context = { workspaceId, userId: owner.id, rootId: space };
  await createNode({
    ...context,
    nodeId: channel,
    attributes: { type: 'channel', name: 'Hidden fixture', parentId: space },
  });
  await createNode({
    ...context,
    nodeId: chat,
    rootId: chat,
    attributes: { type: 'chat', collaborators: { [owner.id]: 'editor' } },
  });
  for (let index = 0; index < 105; index++) {
    await createNode({
      ...context,
      nodeId: generateId(IdType.Message),
      attributes: {
        type: 'message',
        parentId: channel,
        subtype: 'standard',
        content: {},
      },
    });
  }
  const page = generateId(IdType.Page);
  await createNode({
    ...context,
    nodeId: page,
    attributes: { type: 'page', name: 'Visible fixture', parentId: space },
  });
  const fetch = () =>
    new NodeUpdatesSynchronizer(
      'chat-policy-test',
      {
        userId: owner.id,
        workspaceId,
        accountId: account.id,
        deviceId: device.id,
      },
      { type: 'node.updates', rootId: space },
      '0'
    ).fetchData();
  const ids = async () => (await fetch())?.items.map(({ data }) => data.nodeId);
  const newNode = (kind: IdType, attributes: NodeAttributes) => {
    const ydoc = new YDoc();
    ydoc.update(getNodeModel(attributes.type).attributesSchema, attributes);
    const createdAt = new Date().toISOString();
    return {
      type: 'node.create',
      id: generateId(IdType.Mutation),
      createdAt,
      data: {
        nodeId: generateId(kind),
        updateId: generateId(IdType.Update),
        data: encodeState(ydoc.getState()),
        createdAt,
      },
    };
  };
  const channelMutation = newNode(IdType.Channel, {
    type: 'channel',
    name: 'Disallowed',
    parentId: space,
  });
  const nestedMutation = newNode(IdType.Page, {
    type: 'page',
    name: 'Disallowed',
    parentId: channel,
  });
  const pageMutation = newNode(IdType.Page, {
    type: 'page',
    name: 'Allowed',
    parentId: space,
  });

  const originalSetting = config.chat.enabled;
  try {
    expect(await canSyncRoot(workspaceId, owner.id, chat)).toBe(true);
    expect(await ids()).toContain(channel);
    expect(await ids()).not.toContain(page);

    config.chat.enabled = false;
    const sent: string[] = [];
    const ws = Object.assign(new EventEmitter(), {
      send: (message: string) => sent.push(message),
    });
    const connection = new SocketConnection(
      {
        id: 'chat-policy-sync-fixture',
        accountId: account.id,
        deviceId: device.id,
        client: {
          ip: '127.0.0.1',
          platform: 'test',
          type: 'web',
          version: 'test',
        },
      },
      ws as unknown as WebSocket,
      () => {}
    );
    const handle = connection as unknown as {
      handleSynchronizerInput: (
        message: SynchronizerInputMessage
      ) => Promise<void>;
    };
    const request: SynchronizerInputMessage = {
      type: 'synchronizer.input',
      id: 'sync-fixture',
      userId: owner.id,
      input: { type: 'node.updates', rootId: space },
      cursor: '0',
    };
    const serverConfig = await app.inject({ method: 'GET', url: '/config' });
    expect(serverConfig.json().chatEnabled).toBe(false);
    await handle.handleSynchronizerInput(request);
    await handle.handleSynchronizerInput({ ...request, chatEnabled: true });
    expect(sent).toEqual([]);
    await handle.handleSynchronizerInput({ ...request, chatEnabled: false });
    expect(sent).toHaveLength(1);
    expect(
      JSON.parse(sent[0]!).items.map(
        ({ data }: { data: { nodeId: string } }) => data.nodeId
      )
    ).toEqual([space, page]);
    expect(await canSyncRoot(workspaceId, owner.id, chat)).toBe(false);
    expect(await canSyncRoot(workspaceId, owner.id, space)).toBe(true);
    expect(await ids()).toEqual(expect.arrayContaining([space, page]));
    expect(await ids()).toHaveLength(2);
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspaceId}/mutations/`,
      headers: buildAuthHeader(token),
      payload: { mutations: [channelMutation, nestedMutation, pageMutation] },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results).toEqual([
      { id: channelMutation.id, status: MutationStatus.FORBIDDEN },
      { id: nestedMutation.id, status: MutationStatus.FORBIDDEN },
      { id: pageMutation.id, status: MutationStatus.CREATED },
    ]);
    expect(await ids()).toContain(pageMutation.data.nodeId);
    config.chat.enabled = true;
    expect(await ids()).toContain(channel);
  } finally {
    config.chat.enabled = originalSetting;
  }
});

it('fails closed for foreign, missing, cyclic, and overlong live ancestry', async () => {
  const account = await createAccount();
  const [workspace, foreign] = await Promise.all([
    createWorkspace({ createdBy: account.id }),
    createWorkspace({ createdBy: account.id }),
  ]);
  const [owner, foreignOwner] = await Promise.all([
    createUser({ account, workspaceId: workspace.id, role: 'owner' }),
    createUser({ account, workspaceId: foreign.id, role: 'owner' }),
  ]);
  const [space, foreignSpace] = await Promise.all([
    createSpaceNode({ workspaceId: workspace.id, userId: owner.id }),
    createSpaceNode({ workspaceId: foreign.id, userId: foreignOwner.id }),
  ]);
  const descendants = Array.from({ length: 128 }, () =>
    generateId(IdType.Page)
  );
  const foreignLink = generateId(IdType.Page);
  const orphan = generateId(IdType.Page);
  const cycle = generateId(IdType.Page);
  const row = (id: string, parentId: string) => ({
    id,
    workspace_id: workspace.id,
    root_id: space,
    attributes: JSON.stringify({ type: 'page', name: 'Fixture', parentId }),
    created_at: new Date(),
    created_by: owner.id,
    revision: '1',
  });
  await database
    .insertInto('nodes')
    .values([
      ...descendants.map((id, index) =>
        row(id, descendants[index - 1] ?? space)
      ),
      row(foreignLink, foreignSpace),
      row(orphan, generateId(IdType.Page)),
      row(cycle, cycle),
    ])
    .execute();

  const originalSetting = config.chat.enabled;
  try {
    config.chat.enabled = false;
    const candidates = [
      descendants[126]!,
      descendants[127]!,
      foreignLink,
      orphan,
      cycle,
    ];
    const allowed = await database
      .selectFrom('nodes as n')
      .select('n.id')
      .where('n.id', 'in', candidates)
      .where(chatPolicyAllowsNode(sql.ref('n.id'), workspace.id))
      .execute();
    expect(allowed).toEqual([{ id: descendants[126] }]);
  } finally {
    config.chat.enabled = originalSetting;
  }
});

it('filters conversations before browse and search pagination while preserving Page reads and comments', async () => {
  const [account, guest] = await Promise.all([
    createAccount(),
    createAccount(),
  ]);
  const { id: workspaceId } = await createWorkspace({ createdBy: account.id });
  const [owner, reader, ownerDevice, readerDevice] = await Promise.all([
    createUser({ account, workspaceId, role: 'owner' }),
    createUser({ account: guest, workspaceId, role: 'guest' }),
    createDevice({ accountId: account.id }),
    createDevice({ accountId: guest.id }),
  ]);
  const space = await createSpaceNode({ workspaceId, userId: owner.id });
  const context = { workspaceId, userId: owner.id, rootId: space };
  const put = async (
    id: string,
    attributes: NodeAttributes,
    rootId = space
  ) => {
    expect(
      await createNode({ ...context, rootId, nodeId: id, attributes })
    ).toBe(true);
    return id;
  };
  const chatId = generateId(IdType.Chat);
  const chat = await put(
    chatId,
    {
      type: 'chat',
      collaborators: { [owner.id]: 'viewer', [reader.id]: 'viewer' },
    },
    chatId
  );
  const channel = await put(generateId(IdType.Channel), {
    type: 'channel',
    name: 'Fixture channel',
    parentId: space,
  });
  const putPage = (name: string, parentId: string, rootId = space) =>
    put(generateId(IdType.Page), { type: 'page', name, parentId }, rootId);
  const page = await putPage('Regular shared page', space);
  const otherPage = await putPage('Second regular page', space);
  const privatePage = await putPage('Private page', space);
  const inChat = await putPage('Direct chat page', chat, chat);
  const inChannel = await putPage('Channel page', channel);
  const db = await put(generateId(IdType.Database), {
    type: 'database',
    name: 'Channel database',
    parentId: inChannel,
    fields: {},
  });
  const record = await put(generateId(IdType.Record), {
    type: 'record',
    name: 'Channel record',
    databaseId: db,
    parentId: db,
    fields: {},
  });
  for (const page_id of [page, inChat]) {
    await database
      .insertInto('page_shares')
      .values({ page_id, viewer_id: reader.id })
      .execute();
  }
  const groupId = generateId(IdType.Space);
  const provenance = {
    workspace_id: workspaceId,
    group_id: groupId,
    created_by: owner.id,
  };
  await database
    .insertInto('workspace_groups')
    .values({
      id: groupId,
      workspace_id: workspaceId,
      name: 'Fixture group',
      created_by: owner.id,
      updated_by: owner.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_members')
    .values({
      ...provenance,
      user_id: reader.id,
    })
    .execute();
  await database
    .insertInto('workspace_group_grants')
    .values(
      [inChannel, otherPage].map((target_id) => ({
        ...provenance,
        target_id,
        role: 'viewer' as const,
      }))
    )
    .execute();

  const paragraph = (parentId: string) => ({
    id: 'paragraph',
    parentId,
    index: 'a0',
    type: 'paragraph' as const,
    content: [{ type: 'text' as const, text: 'fixtureorbit' }],
  });
  for (const nodeId of [
    page,
    otherPage,
    privatePage,
    inChat,
    inChannel,
    record,
  ]) {
    await createDocument({
      ...context,
      nodeId,
      rootId: nodeId === inChat ? chat : space,
      content: { type: 'rich_text', blocks: { paragraph: paragraph(nodeId) } },
    });
  }
  const putMessage = (parentId: string, referenceId?: string) => {
    const id = generateId(IdType.Message);
    return put(id, {
      type: 'message',
      subtype: 'standard',
      parentId,
      referenceId,
      content: { paragraph: paragraph(id) },
    });
  };
  const comment = await putMessage(page);
  const reply = await putMessage(page, comment);
  const channelMessage = await putMessage(channel);
  await refreshBodySearchBatch();
  const commentNodes = () =>
    database
      .selectFrom('nodes')
      .select(['id', 'attributes'])
      .where('id', 'in', [comment, reply, channelMessage])
      .orderBy('id')
      .execute();
  const before = await commentNodes();

  const ownerHeaders = buildAuthHeader(ownerDevice.token);
  const readerHeaders = buildAuthHeader(readerDevice.token);
  const prefix = `/client/v1/workspaces/${workspaceId}`;
  const get = (path: string, headers = readerHeaders) =>
    app.inject({ method: 'GET', url: prefix + path, headers });
  const snapshot = (id: string, headers = readerHeaders, suffix = '') =>
    get(`/bodies/${id}/snapshot${suffix}`, headers);
  const presence = (id: string, headers = readerHeaders) =>
    get(`/bodies/${id}/presence`, headers);
  const search = async (
    headers = readerHeaders,
    limit = 20,
    cursor?: string
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: `${prefix}/bodies/search`,
      headers,
      payload: { q: 'fixtureorbit', limit, cursor },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{
      results: { id: string }[];
      nextCursor: string | null;
    }>();
  };
  const browseRoots = async () => {
    const response = await get('/browse');
    expect(response.statusCode).toBe(200);
    return response.json<{
      items: { id: string }[];
      nextCursor: string | null;
    }>();
  };
  const ids = (items: { id: string }[]) => items.map(({ id }) => id).sort();
  const cacheAccess = async (
    nodeIds: string[],
    headers: typeof ownerHeaders,
    expectedAccount: string,
    expectedUser: string
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: prefix + '/cached-node-access',
      headers,
      payload: { nodeIds },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.json()).toMatchObject({
      accountId: expectedAccount,
      userId: expectedUser,
      workspaceId,
    });
    return response.json<{ nodeIds: string[] }>().nodeIds.sort();
  };
  const participant = {
    accountId: account.id,
    deviceId: ownerDevice.device.id,
    userId: owner.id,
    workspaceId,
  };
  const openBody = (documentId: string) =>
    new DocumentUpdateSynchronizer(
      'chat-policy-document',
      participant,
      { type: 'document.scoped.updates', rootId: space, documentId },
      '0'
    ).fetchData();
  const activities = () =>
    new RecordActivitySynchronizer(
      'chat-policy-activity',
      participant,
      { type: 'record.activity', rootId: space },
      '0'
    ).fetchData();

  const originalSetting = config.chat.enabled;
  try {
    config.chat.enabled = true;
    expect((await openBody(inChannel))?.items[0]?.data.documentId).toBe(
      inChannel
    );
    expect((await activities())?.items[0]?.data.nodeId).toBe(record);
    const fullPage = await snapshot(page, ownerHeaders);
    const sharedPage = await snapshot(page);
    const fullContentOnly = await snapshot(page, ownerHeaders, '?view=content');
    expect(fullPage.statusCode).toBe(200);
    expect(fullPage.json()).toMatchObject({ id: page, mode: 'crdt' });
    expect(fullContentOnly.json().offlineAllowed).toBe(true);
    expect(String(fullPage.json().revision)).toMatch(/^\d+$/);
    expect(new YDoc(fullPage.json().state).getObject()).toEqual(
      fullPage.json().content
    );
    expect(fullContentOnly.json()).toEqual({ ...fullPage.json(), state: null });
    expect(sharedPage.statusCode).toBe(200);
    expect(sharedPage.json()).toEqual({
      ...fullPage.json(),
      mode: 'shared',
      state: null,
    });
    expect(ids((await browseRoots()).items)).toEqual(
      [page, otherPage, inChat, inChannel].sort()
    );
    expect(ids((await search()).results)).toEqual(
      [page, otherPage, inChat, inChannel, record].sort()
    );
    const candidates = [
      page,
      otherPage,
      inChat,
      inChannel,
      record,
      chat,
      channel,
    ];
    expect(
      await cacheAccess(
        [...candidates, generateId(IdType.Page)],
        ownerHeaders,
        account.id,
        owner.id
      )
    ).toEqual(candidates.toSorted());
    expect(
      await cacheAccess(candidates, readerHeaders, guest.id, reader.id)
    ).toEqual([inChat, chat].sort());
    for (const id of [inChat, inChannel, record]) {
      expect((await snapshot(id, ownerHeaders)).json()).toMatchObject({
        mode: 'crdt',
        offlineAllowed: false,
      });
      const shared = await snapshot(id, readerHeaders, '?view=content');
      expect(shared.statusCode).toBe(200);
      expect(shared.json().offlineAllowed).toBe(false);
      const metadata = await presence(id, readerHeaders);
      expect(metadata.statusCode).toBe(200);
      expect(metadata.json()).toEqual({ revision: shared.json().revision });
      expect((await get(`/browse/${id}`)).statusCode).toBe(200);
    }

    config.chat.enabled = false;
    expect(await openBody(inChannel)).toBeNull();
    expect(await activities()).toBeNull();
    expect((await openBody(page))?.items[0]?.data.documentId).toBe(page);
    expect(
      await cacheAccess(candidates, ownerHeaders, account.id, owner.id)
    ).toEqual([page, otherPage].sort());
    expect(
      await cacheAccess(candidates, readerHeaders, guest.id, reader.id)
    ).toEqual([]);
    expect((await snapshot(page, ownerHeaders)).body).toBe(fullPage.body);
    expect((await snapshot(page)).body).toBe(sharedPage.body);
    expect((await snapshot(page, ownerHeaders, '?view=content')).body).toBe(
      fullContentOnly.body
    );
    expect((await snapshot(page, ownerHeaders)).headers['cache-control']).toBe(
      'private, no-store'
    );
    expect(ids((await browseRoots()).items)).toEqual([page, otherPage].sort());
    const shared = await get('/page-shares/mine');
    expect(shared.statusCode).toBe(200);
    expect(ids(shared.json().pages)).toEqual([page, otherPage].sort());
    const visibleChildren = await get(
      `/browse/${space}/children`,
      ownerHeaders
    );
    expect(visibleChildren.statusCode).toBe(200);
    expect(ids(visibleChildren.json().items)).toEqual(
      [page, otherPage, privatePage].sort()
    );

    for (const headers of [ownerHeaders, readerHeaders]) {
      const missing = await snapshot(generateId(IdType.Page), headers);
      expect(missing.statusCode).toBe(404);
      for (const id of [inChat, inChannel, record]) {
        const deniedPresence = await presence(id, headers);
        expect(deniedPresence.statusCode).toBe(404);
        expect(deniedPresence.body).toBe(missing.body);
        for (const suffix of ['', '?view=content']) {
          const denied = await snapshot(id, headers, suffix);
          expect(denied.statusCode).toBe(404);
          expect(denied.body).toBe(missing.body);
        }
        expect((await get(`/browse/${id}`, headers)).statusCode).toBe(404);
      }
      expect(
        (await get(`/browse/${inChannel}/children`, headers)).statusCode
      ).toBe(404);
    }
    const first = await search(readerHeaders, 1);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await search(readerHeaders, 1, first.nextCursor!);
    expect(second.nextCursor).toBeNull();
    expect(ids([...first.results, ...second.results])).toEqual(
      [page, otherPage].sort()
    );
    expect(ids((await search(ownerHeaders)).results)).toEqual(
      [page, otherPage, privatePage].sort()
    );

    const allowedNodes = await database
      .selectFrom('nodes as n')
      .select('n.id')
      .where('n.id', 'in', [comment, reply, channelMessage, channel, chat])
      .where(chatPolicyAllowsNode(sql.ref('n.id'), sql.ref('n.workspace_id')))
      .execute();
    expect(ids(allowedNodes)).toEqual([comment, reply].sort());
    expect(await commentNodes()).toEqual(before);

    // Simulate a committed move while denormalized path/index data can lag.
    await database
      .updateTable('nodes')
      .set({
        attributes: JSON.stringify({
          type: 'page',
          name: 'Second regular page',
          parentId: channel,
        }),
      })
      .where('id', '=', otherPage)
      .execute();
    expect((await snapshot(otherPage)).statusCode).toBe(404);
    expect((await get(`/browse/${otherPage}`)).statusCode).toBe(404);
    expect(ids((await search()).results)).toEqual([page]);
    expect(
      await cacheAccess([page, otherPage], ownerHeaders, account.id, owner.id)
    ).toEqual([page]);
  } finally {
    config.chat.enabled = originalSetting;
  }
});
