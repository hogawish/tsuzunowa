import { EventEmitter } from 'node:events';

import { expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';

import type {
  Message,
  SyncDocumentUpdatesInput,
  SynchronizerOutputMessage,
} from '@colanode/core';
import { createDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';
import { socketService } from '@colanode/server/services/socket-service';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';

import {
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

class TestSocket extends EventEmitter {
  public readonly messages: Message[] = [];
  public readonly close = vi.fn();
  public send(data: string) {
    this.messages.push(JSON.parse(data));
  }
  public receive(message: Message) {
    this.emit('message', JSON.stringify(message));
  }
}

const fixture = async () => {
  const account = await createAccount();
  const { device } = await createDevice({ accountId: account.id });
  const addSocket = async (socket: TestSocket) => {
    const id = await socketService.initSocket(
      { id: account.id, deviceId: device.id },
      { ip: '127.0.0.1', platform: 'test', version: 'test', type: 'web' }
    );
    expect(
      await socketService.addConnection(id, socket as unknown as WebSocket)
    ).toBe(true);
  };
  return { account, device, addSocket };
};

it('keeps the active connection registered when its predecessor closes late', async () => {
  const { account, device, addSocket } = await fixture();
  const before = new TestSocket();
  const current = new TestSocket();
  const changed = { type: 'account.updated', accountId: account.id } as const;
  try {
    await addSocket(before);
    eventBus.publish(changed);
    expect(before.messages).toEqual([changed]);

    await addSocket(current);
    expect(before.close).toHaveBeenCalledOnce();
    before.emit('close');
    eventBus.publish(changed);
    expect(current.messages).toEqual([changed]);

    eventBus.publish({
      type: 'device.deleted',
      accountId: account.id,
      deviceId: device.id,
    });
    expect(current.close).toHaveBeenCalledOnce();
    eventBus.publish(changed);
    expect(current.messages).toEqual([changed]);
  } finally {
    before.emit('close');
    current.emit('close');
  }
});

it('coalesces repeated requests and delivers updates committed during an empty lookup', async () => {
  const { account, addSocket } = await fixture();
  const workspace = await createWorkspace({ createdBy: account.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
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
  const socket = new TestSocket();
  const request = {
    type: 'synchronizer.input',
    id: 'documents',
    userId: owner.id,
    cursor: '0',
    input: { type: 'document.updates', rootId: space },
  } as const;
  const { promise: queried, resolve: queryReturned } =
    Promise.withResolvers<void>();
  const { promise: resume, resolve: release } = Promise.withResolvers<void>();
  const original = DocumentUpdateSynchronizer.prototype.fetchData;
  const fetch = vi
    .spyOn(DocumentUpdateSynchronizer.prototype, 'fetchData')
    .mockImplementationOnce(async function (this: DocumentUpdateSynchronizer) {
      const output = await original.call(this);
      queryReturned();
      await resume;
      return output;
    });
  try {
    await addSocket(socket);
    socket.receive(request);
    await queried;
    for (let i = 0; i < 20; i++) socket.receive(request);
    const result = await createDocument({
      nodeId: page,
      workspaceId: workspace.id,
      userId: owner.id,
      content: { type: 'rich_text', blocks: {} },
    });
    expect(result).toBeTruthy();
    expect(fetch).toHaveBeenCalledOnce();
    expect(socket.messages).toEqual([]);
    release();
    await vi.waitFor(() => expect(socket.messages).toHaveLength(1));
    const message = socket
      .messages[0] as SynchronizerOutputMessage<SyncDocumentUpdatesInput>;
    expect(message.type).toBe('synchronizer.output');
    expect(
      message.items.map(({ cursor, data }) => [cursor, data.documentId])
    ).toEqual([[result?.document.revision, page]]);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    release();
    socket.emit('close');
    fetch.mockRestore();
  }
});
