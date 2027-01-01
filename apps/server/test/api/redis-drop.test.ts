import { EventEmitter } from 'node:events';

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import type { Message, SynchronizerInput } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { suspendAccount } from '@colanode/server/lib/account-suspension';
import { config } from '@colanode/server/lib/config';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { eventBus, EventBusService } from '@colanode/server/lib/event-bus';
import { updateNode } from '@colanode/server/lib/nodes';
import { ipRestriction } from '@colanode/server/services/ip-restriction-service';
import { jobService } from '@colanode/server/services/job-service';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { socketService } from '@colanode/server/services/socket-service';
import {
  type DocumentUpdateWindows,
  DocumentUpdateSynchronizer,
} from '@colanode/server/synchronizers/document-updates';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import type { Event } from '@colanode/server/types/events';

import {
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const { mode } = config;
const { eventsChannel } = config.redis;
const other = new EventBusService();
const heard: Event[] = [];
const heardByOther: Event[] = [];

beforeAll(async () => {
  config.mode = 'cluster';
  config.redis.eventsChannel = `redis-drop-${process.pid}`;
  await eventBus.init();
  await other.init();
  eventBus.subscribe((event) => heard.push(event));
  other.subscribe((event) => heardByOther.push(event));
});

afterAll(() => {
  config.mode = mode;
  config.redis.eventsChannel = eventsChannel;
});

afterEach(() => vi.restoreAllMocks());

class TestSocket extends EventEmitter {
  public readonly messages: Message[] = [];
  public readonly readyState = WebSocket.OPEN;
  public readonly pause = vi.fn();
  public readonly resume = vi.fn();
  public readonly close = vi.fn();

  public send(data: string) {
    this.messages.push(JSON.parse(data));
  }
}

const connect = async (account: { id: string }) => {
  const { device } = await createDevice({ accountId: account.id });
  const id = await socketService.initSocket(
    { id: account.id, deviceId: device.id },
    { ip: '127.0.0.1', platform: 'test', version: 'test', type: 'web' }
  );
  const socket = new TestSocket();
  expect(
    await socketService.addConnection(id, socket as unknown as WebSocket)
  ).toBe(true);
  return { socket, device };
};

/** Waits for what comes after everything that there is now. */
const follow = async (
  socket: TestSocket,
  userId: string,
  input: SynchronizerInput
) => {
  const table = {
    collaborations: 'collaborations',
    'node.updates': 'node_updates',
    'document.updates': 'document_updates',
    'document.updates.text': 'document_updates',
    'document.scoped.updates': 'document_updates',
    'document.scoped.updates.text': 'document_updates',
  }[input.type as string] as 'node_updates';
  const { revision } = await database
    .selectFrom(table)
    .select((eb) => eb.fn.max('revision').as('revision'))
    .executeTakeFirstOrThrow();
  socket.emit(
    'message',
    JSON.stringify({
      type: 'synchronizer.input',
      id: input.type,
      userId,
      cursor: String(revision ?? 0),
      input,
    })
  );
  const { users } = [
    ...(
      socketService as unknown as { connections: Map<string, SocketConnection> }
    ).connections.values(),
  ]
    .map(
      (connection) =>
        connection as unknown as {
          socket: unknown;
          users: Map<
            string,
            { synchronizers: Map<string, { waitingForEvent: boolean }> }
          >;
        }
    )
    .find((connection) => connection.socket === socket)!;
  await vi.waitFor(() =>
    expect(
      users.get(userId)?.synchronizers.get(input.type)?.waitingForEvent
    ).toBe(true)
  );
};

const outputs = (socket: TestSocket, id: string) =>
  socket.messages.filter(
    (message) => message.type === 'synchronizer.output' && message.id === id
  );

/** What another server does while this one hears nothing. */
const unheard = async (work: () => Promise<unknown>) => {
  const publish = vi
    .spyOn(eventBus, 'publish')
    .mockImplementation(() => undefined);
  await work();
  expect(publish).toHaveBeenCalled();
  publish.mockRestore();
};

const cutListeners = () =>
  redis.sendCommand(['CLIENT', 'KILL', 'TYPE', 'pubsub']);

const createMember = async (workspaceId: string) => {
  const account = await createAccount();
  const user = await createUser({
    workspaceId,
    account,
    role: 'collaborator',
  });
  return { account, user, ...(await connect(account)) };
};

const setUp = async () => {
  const owner = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  const ownerUser = await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  const scope = { workspaceId: workspace.id, userId: ownerUser.id };
  const share = (rootId: string, userId: string, isShared: boolean) =>
    updateNode({
      ...scope,
      nodeId: rootId,
      updater: (attributes) => {
        if (attributes.type !== 'space') return attributes;
        const collaborators = { ...attributes.collaborators };
        if (isShared) collaborators[userId] = 'viewer';
        else delete collaborators[userId];
        return { ...attributes, collaborators };
      },
    });
  return { workspace, scope, share };
};

it('listens again after its connection was cut, and says that events were missed', async () => {
  heard.length = 0;
  expect(Number(await cutListeners())).toBeGreaterThanOrEqual(2);
  await vi.waitFor(() =>
    expect(heard).toContainEqual({ type: 'events.missed' })
  );
  await vi.waitFor(() =>
    expect(heardByOther).toContainEqual({ type: 'events.missed' })
  );
  const event = { type: 'account.updated', accountId: 'after' } as const;
  other.publish(event);
  await vi.waitFor(() => expect(heard).toContainEqual(event));
});

it('tells the others once it can, when an event could not be sent', async () => {
  heardByOther.length = 0;
  const id = await redis.sendCommand(['CLIENT', 'ID']);
  const lost = Array.from(
    { length: 5 },
    (_, i) => ({ type: 'account.updated', accountId: `lost-${i}` }) as const
  );
  const down = new Promise((resolve) => redis.once('error', resolve));
  // The connection ends in front of the first one, and is down for the rest.
  const killed = redis
    .sendCommand(['CLIENT', 'KILL', 'ID', String(id), 'SKIPME', 'no'])
    .catch(() => undefined);
  eventBus.publish(lost[0]!);
  await down;
  expect(redis.isReady).toBe(false);
  for (const event of lost.slice(1)) eventBus.publish(event);
  await killed;
  expect(await eventBus.flush(5_000)).toBe(true);
  await vi.waitFor(() =>
    expect(heardByOther).toContainEqual({ type: 'events.missed' })
  );
  // They are not kept to be sent all at once.
  expect(heardByOther).not.toContainEqual(lost[4]);
});

it('tries again when Redis refuses an event', async () => {
  heardByOther.length = 0;
  vi.spyOn(redis, 'publish').mockRejectedValueOnce(new Error('OOM'));
  eventBus.publish({ type: 'account.updated', accountId: 'refused' });
  expect(await eventBus.flush(0)).toBe(false);
  expect(await eventBus.flush(5_000)).toBe(true);
  await vi.waitFor(() =>
    expect(heardByOther).toContainEqual({ type: 'events.missed' })
  );
});

it('shows a space that was shared meanwhile, and what changed in the others', async () => {
  const { workspace, scope, share } = await setUp();
  const { user, socket } = await createMember(workspace.id);
  const known = await createSpaceNode(scope);
  const added = await createSpaceNode(scope);
  await share(known, user.id, true);
  const page = await createPageNode({
    ...scope,
    parentId: known,
    rootId: known,
  });
  const content = { type: 'rich_text' as const, blocks: {} };
  await createDocument({ ...scope, nodeId: page, content });
  await follow(socket, user.id, { type: 'collaborations' });
  await follow(socket, user.id, { type: 'node.updates', rootId: known });
  await follow(socket, user.id, {
    type: 'document.scoped.updates.text',
    rootId: known,
    documentId: page,
  });
  socket.messages.length = 0;

  let created = '';
  await unheard(async () => {
    await share(added, user.id, true);
    created = await createPageNode({
      ...scope,
      parentId: known,
      rootId: known,
    });
    await updateDocument({
      ...scope,
      documentId: page,
      updater: (current) => ({
        ...current,
        blocks: {
          a: {
            id: 'a',
            type: 'paragraph',
            parentId: page,
            index: 'a0',
            content: [{ type: 'text', text: 'new' }],
          },
        },
      }),
    } as Parameters<typeof updateDocument>[0]);
  });
  expect(socket.messages).toEqual([]);

  await cutListeners();
  await vi.waitFor(() => {
    expect(outputs(socket, 'collaborations')).toMatchObject([
      { items: [{ data: { nodeId: added, deletedAt: null } }] },
    ]);
    expect(outputs(socket, 'node.updates')).toMatchObject([
      { items: [{ data: { nodeId: created } }] },
    ]);
    expect(outputs(socket, 'document.scoped.updates.text')).toMatchObject([
      { items: [{ data: { documentId: page } }] },
    ]);
  });
  expect(socket.messages).toContainEqual({
    type: 'workspace.updated',
    workspaceId: workspace.id,
  });
  // The streams of the added space are not refused any more.
  await follow(socket, user.id, { type: 'node.updates', rootId: added });
  socket.emit('close');
});

it.each([
  'node.updates',
  'document.updates',
  'document.updates.text',
  'document.scoped.updates',
  'document.scoped.updates.text',
] as const)(
  'does not forget to read %s again while the first answer is on its way',
  async (type) => {
    const { workspace, scope, share } = await setUp();
    const { user, socket } = await createMember(workspace.id);
    const rootId = await createSpaceNode(scope);
    await share(rootId, user.id, true);
    const page = await createPageNode({ ...scope, parentId: rootId, rootId });
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const fetch = vi
      .spyOn(
        type === 'node.updates'
          ? NodeUpdatesSynchronizer.prototype
          : DocumentUpdateSynchronizer.prototype,
        'fetchData'
      )
      .mockImplementationOnce(async () => {
        asked.resolve();
        await answer.promise;
        return null;
      });
    // The very first request of this stream on the connection.
    const following = follow(
      socket,
      user.id,
      type === 'document.scoped.updates' ||
        type === 'document.scoped.updates.text'
        ? { type, rootId, documentId: page }
        : { type, rootId }
    ).catch(() => undefined);
    await asked.promise;
    expect(fetch).toHaveBeenCalledOnce();
    let changed = page;
    await unheard(async () => {
      if (type === 'node.updates')
        changed = await createPageNode({ ...scope, parentId: rootId, rootId });
      else
        await createDocument({
          ...scope,
          nodeId: page,
          content: { type: 'rich_text', blocks: {} },
        });
    });
    eventBus.publish({ type: 'events.missed' });
    // Until both rounds, access and content, have passed this connection.
    await vi.waitFor(() =>
      expect(
        (socketService as unknown as { rereading: boolean }).rereading
      ).toBe(false)
    );
    expect(outputs(socket, type)).toEqual([]);
    answer.resolve();
    await vi.waitFor(() =>
      expect(outputs(socket, type)).toMatchObject([
        {
          items: [
            {
              data:
                type === 'node.updates'
                  ? { nodeId: changed }
                  : { documentId: changed },
            },
          ],
        },
      ])
    );
    await following;
    socket.emit('close');
  }
);

it('does not answer a newer change of an open document with an older read', async () => {
  const { workspace, scope, share } = await setUp();
  const { user, socket, device } = await createMember(workspace.id);
  const root = await createSpaceNode(scope);
  await share(root, user.id, true);
  const page = await createPageNode({ ...scope, parentId: root, rootId: root });
  await follow(socket, user.id, {
    type: 'document.scoped.updates.text',
    rootId: root,
    documentId: page,
  });
  const connection = (
    socketService as unknown as { connections: Map<string, SocketConnection> }
  ).connections.get(device.id)!;
  // What the round read for the first of the readers of this document.
  const windows: DocumentUpdateWindows = new Map();
  await connection.rereadContent(windows);
  expect(windows.size).toBe(1);

  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  vi.spyOn(
    DocumentUpdateSynchronizer.prototype,
    'fetchData'
  ).mockImplementationOnce(async () => {
    asked.resolve();
    await answer.promise;
    return null;
  });
  eventBus.publish({
    type: 'document.update.created',
    documentId: page,
    rootId: root,
    workspaceId: workspace.id,
  });
  await asked.promise;
  await createDocument({
    ...scope,
    nodeId: page,
    content: { type: 'rich_text', blocks: {} },
  });
  await connection.rereadContent(windows);
  answer.resolve();
  await vi.waitFor(() =>
    expect(outputs(socket, 'document.scoped.updates.text')).toMatchObject([
      { items: [{ data: { documentId: page } }] },
    ])
  );
  socket.emit('close');
});

it('takes away what may not be seen any more', async () => {
  const { workspace, scope, share } = await setUp();
  const removed = await createMember(workspace.id);
  const signedOut = await createMember(workspace.id);
  const suspended = await createMember(workspace.id);
  const expelled = await createMember(workspace.id);
  const staying = await createMember(workspace.id);
  const root = await createSpaceNode(scope);
  await share(root, removed.user.id, true);
  await share(root, expelled.user.id, true);
  for (const { socket, user } of [removed, expelled]) {
    await follow(socket, user.id, { type: 'collaborations' });
    await follow(socket, user.id, { type: 'node.updates', rootId: root });
    socket.messages.length = 0;
  }

  await unheard(async () => {
    await share(root, removed.user.id, false);
    await createPageNode({ ...scope, parentId: root, rootId: root });
    await database
      .deleteFrom('devices')
      .where('id', '=', signedOut.device.id)
      .execute();
    expect(
      await suspendAccount({
        accountId: suspended.account.id,
        actorId: null,
        confirmOnlyOwner: true,
      })
    ).toMatchObject({ type: 'success' });
    await database
      .updateTable('users')
      .set({ role: 'none' })
      .where('id', '=', expelled.user.id)
      .execute();
  });
  await cutListeners();

  await vi.waitFor(() => {
    expect(outputs(removed.socket, 'collaborations')).toMatchObject([
      { items: [{ data: { nodeId: root, deletedAt: expect.any(String) } }] },
    ]);
    // Signs them out in the app as well.
    expect(signedOut.socket.close).toHaveBeenCalledWith(4001);
    expect(suspended.socket.close).toHaveBeenCalledWith(4001);
    // The app asks which workspaces are left.
    expect(expelled.socket.messages).toContainEqual({
      type: 'account.updated',
      accountId: expelled.account.id,
    });
    expect(staying.socket.messages).not.toEqual([]);
  });
  // Nothing of the space follows, now or with its next change.
  await createPageNode({ ...scope, parentId: root, rootId: root });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(outputs(removed.socket, 'node.updates')).toEqual([]);
  expect(outputs(expelled.socket, 'node.updates')).toEqual([]);
  expect(outputs(expelled.socket, 'collaborations')).toEqual([]);
  expect(staying.socket.close).not.toHaveBeenCalled();
  for (const { socket } of [removed, expelled, staying]) socket.emit('close');
});

it('reads the IP restriction again', async () => {
  // The real one would count this file as a server in the other test files.
  const reload = vi.spyOn(ipRestriction, 'reload').mockResolvedValue();
  await ipRestriction.start();
  reload.mockClear();
  try {
    eventBus.publish({ type: 'events.missed' });
    expect(reload).toHaveBeenCalled();
  } finally {
    ipRestriction.stop();
  }
});

it('reads for a few connections at a time, and again after a failure', async () => {
  const { workspace } = await setUp();
  const members: Awaited<ReturnType<typeof createMember>>[] = [];
  for (let i = 0; i < 12; i++) members.push(await createMember(workspace.id));
  let running = 0;
  let most = 0;
  let calls = 0;
  const rereadAccess = SocketConnection.prototype.rereadAccess;
  vi.spyOn(SocketConnection.prototype, 'rereadAccess').mockImplementation(
    async function (this: SocketConnection) {
      if (++calls === 1) throw new Error('The database does not answer');
      most = Math.max(most, ++running);
      await rereadAccess.call(this).finally(() => running--);
    }
  );
  vi.spyOn(SocketConnection.prototype, 'logEventFailure');
  // They ask at the same time and get one round, and one more for the rest.
  for (let i = 0; i < 10; i++) eventBus.publish({ type: 'events.missed' });
  await vi.waitFor(
    () => {
      for (const { socket, account } of members)
        expect(socket.messages).toContainEqual({
          type: 'account.updated',
          accountId: account.id,
        });
      expect(calls).toBe(2 * members.length);
    },
    { timeout: 10_000 }
  );
  expect(most).toBeLessThanOrEqual(4);
  for (const { socket } of members) socket.emit('close');
});

it('sets up the recurring jobs again when Redis lost them', async () => {
  await jobService.initQueue();
  const queue = (jobService as unknown as { jobQueue: import('bullmq').Queue })
    .jobQueue;
  const names = async () =>
    (await queue.getJobSchedulers()).map(({ key }) => key).toSorted();
  try {
    const before = await names();
    expect(before).toContain('body.search.refresh');
    await queue.obliterate({ force: true });
    for (const name of before) await queue.removeJobScheduler(name);
    expect(await names()).toEqual([]);
    const client = await queue.client;
    const id = await (
      client as unknown as { client(command: 'ID'): Promise<number> }
    ).client('ID');
    await redis.sendCommand(['CLIENT', 'KILL', 'ID', String(id)]);
    await vi.waitFor(async () => expect(await names()).toEqual(before), {
      timeout: 5_000,
    });
  } finally {
    await queue.close();
  }
});
