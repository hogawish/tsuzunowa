import { EventEmitter } from 'node:events';

import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  generateId,
  IdType,
  type Message,
  type SynchronizerInputMessage,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { createDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import * as groups from '@colanode/server/lib/groups';
import { SocketConnection } from '@colanode/server/services/socket-connection';
import { socketService } from '@colanode/server/services/socket-service';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';
import { NodeInteractionSynchronizer } from '@colanode/server/synchronizers/node-interactions';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

import {
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const client = {
  ip: '127.0.0.1',
  platform: 'test',
  version: 'test',
  type: 'web',
} as const;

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

it('discards a personal interaction result after access is revoked before send', async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
  });
  await database
    .insertInto('node_interactions')
    .values({
      node_id: rootId,
      collaborator_id: user.id,
      root_id: rootId,
      workspace_id: workspace.id,
      last_opened_at: new Date(),
    })
    .execute();
  const emitter = new TestSocket();
  const socket = new SocketConnection(
    {
      id: 'revoke-interaction',
      accountId: account.id,
      deviceId: device.id,
      client,
    },
    emitter as unknown as WebSocket,
    () => {}
  );
  const input = {
    type: 'synchronizer.input',
    id: 'interaction',
    userId: user.id,
    cursor: '0',
    input: { type: 'node.interactions', rootId },
  } satisfies SynchronizerInputMessage;
  const queried = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const fetch = NodeInteractionSynchronizer.prototype.fetchData;
  const pause = vi
    .spyOn(NodeInteractionSynchronizer.prototype, 'fetchData')
    .mockImplementationOnce(async function (this: NodeInteractionSynchronizer) {
      const output = await fetch.call(this);
      queried.resolve();
      await resume.promise;
      return output;
    });
  const serving = (
    socket as unknown as {
      handleSynchronizerInput(input: SynchronizerInputMessage): Promise<void>;
    }
  ).handleSynchronizerInput(input);
  try {
    await Promise.race([
      queried.promise,
      serving.then(() => {
        throw new Error('The interaction read was not reached');
      }),
    ]);
    const { attributes } = await database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', rootId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable('nodes')
      .set({ attributes: JSON.stringify({ ...attributes, collaborators: {} }) })
      .where('id', '=', rootId)
      .execute();
    resume.resolve();
    await serving;
    expect(
      emitter.messages.filter(({ type }) => type === 'synchronizer.output')
    ).toEqual([]);
  } finally {
    resume.resolve();
    await serving.catch(() => {});
    pause.mockRestore();
    socket.close();
  }
});

it('keeps a pending interaction after a transient access check failure', async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
  });
  const emitter = new TestSocket();
  const socket = new SocketConnection(
    {
      id: 'wake-after-failed-access',
      accountId: account.id,
      deviceId: device.id,
      client,
    },
    emitter as unknown as WebSocket,
    () => {}
  );
  const input = {
    type: 'synchronizer.input',
    id: 'wake-interaction',
    userId: user.id,
    cursor: '0',
    input: { type: 'node.interactions', rootId },
  } satisfies SynchronizerInputMessage;
  const event = {
    type: 'node.interaction.updated',
    nodeId: rootId,
    collaboratorId: user.id,
    rootId,
    workspaceId: workspace.id,
  } as const;
  try {
    await (
      socket as unknown as {
        handleSynchronizerInput(input: SynchronizerInputMessage): Promise<void>;
      }
    ).handleSynchronizerInput(input);
    await database
      .insertInto('node_interactions')
      .values({
        node_id: rootId,
        collaborator_id: user.id,
        root_id: rootId,
        workspace_id: workspace.id,
        last_seen_at: new Date(),
      })
      .execute();
    const failure = vi
      .spyOn(groups, 'findSyncReaders')
      .mockRejectedValueOnce(new Error('Access check interrupted'));
    try {
      await expect(socket.handleEvent(event)).rejects.toThrow(
        'Access check interrupted'
      );
      expect(
        emitter.messages.filter(({ type }) => type === 'synchronizer.output')
      ).toEqual([]);
    } finally {
      failure.mockRestore();
    }
    await socket.handleEvent(event);
    expect(
      emitter.messages.filter(({ type }) => type === 'synchronizer.output')
    ).toMatchObject([
      {
        id: input.id,
        items: [{ data: { collaboratorId: user.id, nodeId: rootId } }],
      },
    ]);
  } finally {
    socket.close();
  }
});

it('sends an empty node completion only to a client that requested it', async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const scope = { workspaceId: workspace.id, userId: user.id };
  const rootId = await createSpaceNode(scope);
  const { revision: cursor } = await database
    .selectFrom('node_updates')
    .select('revision')
    .where('root_id', '=', rootId)
    .orderBy('revision', 'desc')
    .executeTakeFirstOrThrow();
  const emitter = new TestSocket();
  const socket = new SocketConnection(
    {
      id: 'completion-test',
      accountId: account.id,
      deviceId: device.id,
      client,
    },
    emitter as unknown as WebSocket,
    () => {}
  );
  const send = vi.spyOn(socket, 'sendMessage');
  const connection = socket as unknown as {
    handleSynchronizerInput: (
      message: SynchronizerInputMessage
    ) => Promise<void>;
  };
  const input = {
    type: 'synchronizer.input',
    id: 'legacy',
    userId: user.id,
    cursor,
    input: { type: 'node.updates', rootId },
  } satisfies SynchronizerInputMessage;
  try {
    await connection.handleSynchronizerInput(input);
    expect(emitter.messages).toEqual([]);
    await connection.handleSynchronizerInput({
      ...input,
      id: 'current',
      notifyCaughtUp: true,
    });
    expect(emitter.messages).toEqual([
      {
        type: 'synchronizer.output',
        id: 'current',
        userId: user.id,
        items: [],
      },
    ]);

    // A device waits for this one before it removes what is archived.
    await connection.handleSynchronizerInput({
      ...input,
      id: 'archives',
      cursor: '0',
      input: { type: 'node.archives', rootId },
      notifyCaughtUp: true,
    });
    expect(emitter.messages.splice(1)).toMatchObject([
      { id: 'archives', items: [] },
    ]);

    const nodeId = await createPageNode({ ...scope, parentId: rootId, rootId });
    await socket.handleEvent({
      type: 'node.created',
      nodeId,
      rootId,
      workspaceId: workspace.id,
    });
    expect(emitter.messages.slice(1)).toMatchObject([
      { id: 'legacy', items: [{ data: { nodeId } }] },
      { id: 'current', items: [{ data: { nodeId } }] },
    ]);
    // Completed streams and subsequent updates carry the authorized Space.
    expect(
      send.mock.calls.map(([, workspaceId, spaceId]) => [workspaceId, spaceId])
    ).toEqual([
      [workspace.id, rootId],
      [workspace.id, rootId],
      [workspace.id, rootId],
      [workspace.id, rootId],
    ]);
  } finally {
    send.mockRestore();
    emitter.emit('close');
  }
});

it.each([
  ['commit', 'node.updates'],
  ['rollback', 'node.updates'],
  ['commit', 'document.updates.text'],
  ['rollback', 'document.updates.text'],
] as const)(
  'sends what waited for a transaction after its %s, without another event, in %s',
  async (end, type) => {
    const account = await createAccount();
    const { device } = await createDevice({ accountId: account.id });
    const workspace = await createWorkspace({ createdBy: account.id });
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    const scope = { workspaceId: workspace.id, userId: user.id };
    const rootId = await createSpaceNode(scope);
    const { revision: cursor } = await database
      .selectFrom('node_updates')
      .select('revision')
      .where('root_id', '=', rootId)
      .executeTakeFirstOrThrow();
    const emitter = new TestSocket();
    new SocketConnection(
      { id: 'held-test', accountId: account.id, deviceId: device.id, client },
      emitter as unknown as WebSocket,
      () => {}
    );
    const trx = await database.startTransaction().execute();
    try {
      const slowId = generateId(IdType.Page);
      const slow = {
        id: generateId(IdType.Update),
        root_id: rootId,
        workspace_id: workspace.id,
        data: new YDoc().getState(),
        created_at: new Date(),
        created_by: user.id,
      };
      const isBody = type === 'document.updates.text';
      await (
        isBody
          ? trx
              .insertInto('document_updates')
              .values({ ...slow, document_id: slowId })
          : trx.insertInto('node_updates').values({ ...slow, node_id: slowId })
      ).execute();
      const quickId = await createPageNode({
        ...scope,
        parentId: rootId,
        rootId,
      });
      if (isBody)
        await createDocument({
          ...scope,
          nodeId: quickId,
          content: { type: 'rich_text', blocks: {} },
        });
      const input: SynchronizerInputMessage = {
        type: 'synchronizer.input',
        id: 'held',
        userId: user.id,
        cursor: isBody ? '0' : cursor,
        input: { type, rootId },
      };
      emitter.emit('message', Buffer.from(JSON.stringify(input)));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(emitter.messages).toEqual([]);

      await trx[end]().execute();
      await vi.waitFor(() => expect(emitter.messages).toHaveLength(1), 3_000);
      expect(emitter.messages[0]).toMatchObject({
        id: 'held',
        items: [...(end === 'commit' ? [slowId] : []), quickId].map(
          (id) => ({ data: isBody ? { documentId: id } : { nodeId: id } })
        ),
      });
    } finally {
      if (!trx.isCommitted && !trx.isRolledBack) await trx.rollback().execute();
      emitter.emit('close');
    }
  }
);

it('refuses a socket ticket issued before its device was deleted', async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const socket = new TestSocket();
  const ticket = await socketService.initSocket(
    { id: account.id, deviceId: device.id },
    client
  );
  await database.deleteFrom('devices').where('id', '=', device.id).execute();

  expect(
    await socketService.addConnection(ticket, socket as unknown as WebSocket)
  ).toBe(false);
  expect(socket.close).toHaveBeenCalledExactlyOnceWith(4001);
});

it('opens one connection per ticket and reads nothing but tickets', async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const issue = () =>
    socketService.initSocket({ id: account.id, deviceId: device.id }, client);
  const tickets = await Promise.all(Array.from({ length: 20 }, issue));
  expect(new Set(tickets).size).toBe(tickets.length);
  for (const ticket of tickets) expect(ticket).toMatch(/^[\w-]{43}$/);

  const sockets = Array.from({ length: 8 }, () => new TestSocket());
  const otherKey = `other:${account.id}`;
  const context = JSON.stringify({
    accountId: account.id,
    deviceId: device.id,
    client,
  });
  await redis.set(otherKey, context, {
    expiration: { type: 'EX', value: 60 },
  });
  try {
    const opened = await Promise.all(
      sockets.map((socket) =>
        socketService.addConnection(tickets[0]!, socket as unknown as WebSocket)
      )
    );
    expect(opened.filter(Boolean)).toHaveLength(1);

    const socket = new TestSocket();
    sockets.push(socket);
    expect(
      await socketService.addConnection(
        otherKey,
        socket as unknown as WebSocket
      )
    ).toBe(false);
    expect(await redis.get(otherKey)).toBe(context);
  } finally {
    for (const socket of sockets) socket.emit('close');
  }
});

it('keeps the replacement connection registered when the previous socket closes late', async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const previous = new TestSocket();
  const current = new TestSocket();
  const add = async (socket: TestSocket) => {
    const id = await socketService.initSocket(
      { id: account.id, deviceId: device.id },
      client
    );
    return socketService.addConnection(id, socket as unknown as WebSocket);
  };
  const event = { type: 'account.updated', accountId: account.id } as const;
  try {
    expect(await add(previous)).toBe(true);
    expect(await add(current)).toBe(true);
    expect(previous.close).toHaveBeenCalledOnce();
    previous.emit('close');
    eventBus.publish(event);
    expect(current.messages).toEqual([event]);

    eventBus.publish({
      type: 'device.deleted',
      accountId: account.id,
      deviceId: device.id,
    });
    expect(current.close).toHaveBeenCalledOnce();
  } finally {
    previous.emit('close');
    current.emit('close');
  }
});

it.each(['document.updates', 'node.updates'] as const)(
  'coalesces repeated %s and remembers relevant updates during an empty lookup',
  async (type) => {
    const account = await createAccount();
    const { device } = await createDevice({ accountId: account.id });
    const workspace = await createWorkspace({ createdBy: account.id });
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    const scope = { workspaceId: workspace.id, userId: user.id };
    const rootId = await createSpaceNode(scope);
    const page = await createPageNode({
      ...scope,
      parentId: rootId,
      rootId,
    });
    const cursor =
      type === 'document.updates'
        ? '0'
        : (
            await database
              .selectFrom('node_updates')
              .select('revision')
              .where('root_id', '=', rootId)
              .orderBy('revision', 'desc')
              .executeTakeFirstOrThrow()
          ).revision;
    const emitter = new TestSocket();
    const socket = new SocketConnection(
      {
        id: 'pending-test',
        accountId: account.id,
        deviceId: device.id,
        client,
      },
      emitter as unknown as WebSocket,
      () => {}
    );
    const input = {
      type: 'synchronizer.input',
      id: 'pending-test',
      userId: user.id,
      cursor,
      input: { type, rootId },
    } satisfies SynchronizerInputMessage;
    const send = () =>
      (
        socket as unknown as {
          handleSynchronizerInput: (
            message: SynchronizerInputMessage
          ) => Promise<void>;
        }
      ).handleSynchronizerInput(input);
    const { promise: queried, resolve: queryReturned } =
      Promise.withResolvers<void>();
    const { promise: resume, resolve: release } = Promise.withResolvers<void>();
    const prototype =
      type === 'document.updates'
        ? DocumentUpdateSynchronizer.prototype
        : NodeUpdatesSynchronizer.prototype;
    const fetch = vi
      .spyOn(prototype, 'fetchData')
      .mockImplementationOnce(async () => {
        queryReturned();
        await resume;
        return null;
      });
    const first = send();
    try {
      await queried;
      await Promise.all(Array.from({ length: 20 }, send));
      expect(fetch).toHaveBeenCalledOnce();
      expect(emitter.messages).toEqual([]);

      const expectedId =
        type === 'document.updates'
          ? page
          : await createPageNode({ ...scope, parentId: rootId, rootId });
      if (type === 'document.updates') {
        expect(
          await createDocument({
            ...scope,
            nodeId: page,
            content: { type: 'rich_text', blocks: {} },
          })
        ).toBeTruthy();
        await socket.handleEvent({
          type: 'document.update.created',
          documentId: page,
          rootId,
          workspaceId: workspace.id,
        });
      } else {
        await socket.handleEvent({
          type: 'node.created',
          nodeId: expectedId,
          rootId,
          workspaceId: workspace.id,
        });
        await socket.handleEvent({
          type: 'node.created',
          nodeId: 'elsewhere',
          rootId: 'elsewhere',
          workspaceId: workspace.id,
        });
      }

      release();
      await first;
      expect(emitter.messages).toHaveLength(1);
      expect(emitter.messages[0]).toMatchObject({
        type: 'synchronizer.output',
        items: [
          {
            data: {
              [type === 'document.updates' ? 'documentId' : 'nodeId']:
                expectedId,
            },
          },
        ],
      });
    } finally {
      release();
      await first;
      emitter.emit('close');
      fetch.mockRestore();
    }
  }
);
