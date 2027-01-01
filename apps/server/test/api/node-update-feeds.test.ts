import { EventEmitter } from 'node:events';

import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import type {
  Message,
  SynchronizerInputMessage,
  SynchronizerOutputMessage,
  SyncNodeUpdatesInput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import * as groups from '@colanode/server/lib/groups';
import * as nodeStates from '@colanode/server/lib/node-states';
import { updateNode } from '@colanode/server/lib/nodes';
import { NodeUpdateFeeds } from '@colanode/server/services/node-update-feeds';
import { SocketConnection } from '@colanode/server/services/socket-connection';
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

type Output = SynchronizerOutputMessage<SyncNodeUpdatesInput>;
type Reads = { readItems: () => Promise<unknown[]> };

const closers: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0)) close();
});

/** A Space that several people can see, and what the server hands them. */
const createSpace = async (people: number) => {
  const feeds = new NodeUpdateFeeds();
  const owner = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  const accounts = [owner];
  for (let i = 1; i < people; i++) accounts.push(await createAccount());
  const members = [];
  for (const account of accounts) {
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: account === owner ? 'owner' : 'collaborator',
    });
    const { device } = await createDevice({ accountId: account.id });
    members.push({ account, user, device });
  }
  const scope = { workspaceId: workspace.id, userId: members[0]!.user.id };
  const rootId = await createSpaceNode(scope);
  const share = (userIds: string[]) =>
    updateNode({
      nodeId: rootId,
      userId: scope.userId,
      workspaceId: workspace.id,
      updater: (attributes) => {
        if (attributes.type !== 'space') return null;
        attributes.collaborators = Object.fromEntries(
          userIds.map((id) => [id, 'admin'])
        );
        return attributes;
      },
    });
  await share(members.map(({ user }) => user.id));

  const publish = () =>
    feeds.publish({
      type: 'node.updated',
      nodeId: rootId,
      rootId,
      workspaceId: workspace.id,
    });

  /** Applies what arrives and asks again, as a device does. */
  const connect = (
    index: number,
    options: {
      cursor?: string;
      delay?: number;
      input?: Partial<SyncNodeUpdatesInput>;
      withStates?: true;
    } = {}
  ) => {
    const { account, device, user } = members[index]!;
    const received: Output[] = [];
    const revisions: string[] = [];
    const state = { cursor: options.cursor ?? '0', asks: true };
    const emitter = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      close: () => {},
      send: (data: string) => {
        const message = JSON.parse(data) as Message;
        if (message.type !== 'synchronizer.output') return;
        const output = message as Output;
        received.push(output);
        for (const { cursor } of output.items) {
          revisions.push(cursor);
          state.cursor = cursor;
        }
        if (output.items.length > 0 && state.asks)
          setTimeout(ask, options.delay ?? 2);
      },
    });
    new SocketConnection(
      { id: device.id, accountId: account.id, deviceId: device.id, client },
      emitter as unknown as WebSocket,
      () => {},
      undefined,
      feeds
    );
    const ask = () => {
      const message = {
        type: 'synchronizer.input',
        id: 'rows',
        userId: user.id,
        cursor: state.cursor,
        input: { type: 'node.updates', rootId, ...options.input },
        notifyCaughtUp: true,
        withStates: options.withStates,
      } satisfies SynchronizerInputMessage;
      emitter.emit('message', Buffer.from(JSON.stringify(message)));
    };
    const close = () => {
      state.asks = false;
      emitter.emit('close');
    };
    closers.push(close);
    ask();
    return {
      received,
      revisions,
      state,
      ask,
      close,
      isCaughtUp: () => received.at(-1)?.items.length === 0,
    };
  };

  const createPage = () =>
    createPageNode({ ...scope, parentId: rootId, rootId });
  const allRevisions = async () =>
    (
      await database
        .selectFrom('node_updates')
        .select('revision')
        .where('root_id', '=', rootId)
        .orderBy('revision')
        .execute()
    ).map(({ revision }) => revision.toString());

  return {
    feeds,
    workspace,
    rootId,
    members,
    share,
    publish,
    connect,
    createPage,
    allRevisions,
  };
};

const settle = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

it('reads once for everybody who has come equally far', async () => {
  const space = await createSpace(6);
  const devices = space.members.map((_, index) => space.connect(index));
  await vi.waitFor(() =>
    expect(devices.every((device) => device.isCaughtUp())).toBe(true)
  );
  await settle(400);

  const reads = vi.spyOn(
    NodeUpdatesSynchronizer.prototype as unknown as Reads,
    'readItems'
  );
  const asked = vi.spyOn(groups, 'findSyncReaders');
  await space.createPage();
  await space.publish();
  // The first change does not wait for a round to come.
  for (const { received } of devices)
    expect(received.at(-1)!.items).toHaveLength(1);
  expect(reads).toHaveBeenCalledOnce();

  await vi.waitFor(() =>
    expect(devices.every((device) => device.isCaughtUp())).toBe(true)
  );
  // They asked again, and one more read told all of them that this was it.
  expect(reads).toHaveBeenCalledTimes(2);
  // Nobody was asked about alone.
  for (const [, , , userIds] of asked.mock.calls)
    expect(userIds).toHaveLength(6);
});

it('gives everybody every change once and in order while many are made', async () => {
  const space = await createSpace(4);
  const devices = space.members.map((_, index) => space.connect(index));
  const reads = vi.spyOn(
    NodeUpdatesSynchronizer.prototype as unknown as Reads,
    'readItems'
  );
  let current = devices[3]!;
  for (let i = 0; i < 160; i++) {
    await space.createPage();
    void space.publish();
    // One connection is lost again and again, and goes on where it was.
    if (i % 25 === 24) {
      const { cursor } = current.state;
      const before = current.revisions;
      current.close();
      current = space.connect(3, { cursor });
      current.revisions.push(...before);
    }
  }
  devices[3] = current;

  const all = await space.allRevisions();
  await vi.waitFor(() => {
    for (const { revisions } of devices) expect(revisions).toEqual(all);
  }, 10_000);
  expect(reads.mock.calls.length).toBeLessThan(80);
});

it('reads together also when some take longer to apply what they got', async () => {
  const space = await createSpace(12);
  const devices = space.members.map((_, index) =>
    space.connect(index, { delay: 5 + index * 8 })
  );
  await vi.waitFor(() =>
    expect(devices.every((device) => device.isCaughtUp())).toBe(true)
  );
  const reads = vi.spyOn(
    NodeUpdatesSynchronizer.prototype as unknown as Reads,
    'readItems'
  );
  for (let i = 0; i < 200; i++) {
    await space.createPage();
    void space.publish();
  }
  const all = await space.allRevisions();
  await vi.waitFor(() => {
    for (const { revisions } of devices) expect(revisions).toEqual(all);
  }, 10_000);
  // If each of them read by itself, it would be hundreds.
  expect(reads.mock.calls.length).toBeLessThan(60);
});

it('sends nothing to somebody who lost the Space, also in a shared read', async () => {
  const space = await createSpace(3);
  const devices = space.members.map((_, index) => space.connect(index));
  await vi.waitFor(() =>
    expect(devices.every((device) => device.isCaughtUp())).toBe(true)
  );
  await settle(400);
  const before = devices[2]!.received.length;

  const [first, second] = space.members;
  const prototype = NodeUpdatesSynchronizer.prototype as unknown as Reads;
  const read = prototype.readItems;
  // They lose it after the rows were read, and before these are sent.
  vi.spyOn(prototype, 'readItems').mockImplementationOnce(async function (
    this: Reads
  ) {
    const items = await read.call(this);
    await space.share([first!.user.id, second!.user.id]);
    return items;
  });
  await space.createPage();
  await space.publish();

  expect(devices[0]!.received.at(-1)!.items).toHaveLength(1);
  expect(devices[1]!.received.at(-1)!.items).toHaveLength(1);
  devices[2]!.ask();
  await settle(600);
  expect(devices[2]!.received).toHaveLength(before);
});

it('does not hold back somebody who is still behind', async () => {
  const space = await createSpace(2);
  const device = space.connect(0);
  await vi.waitFor(() => expect(device.isCaughtUp()).toBe(true));
  await settle(400);
  const single = vi.spyOn(groups, 'findSyncReaders');
  await space.createPage();
  await space.publish();

  // The rest after that round has begun. This one starts from nothing, so it
  // reads by itself.
  const late = space.connect(1);
  const all = await space.allRevisions();
  await vi.waitFor(() => expect(late.revisions).toEqual(all));
  expect(single.mock.calls.map(([, , , userIds]) => userIds)).toContainEqual([
    space.members[1]!.user.id,
  ]);
});

it('shares no read between streams that leave out different things', async () => {
  const space = await createSpace(3);
  const ahead = '9000000000000000000';
  const devices = [
    space.connect(0),
    space.connect(1, { input: { filesAfter: '1' } }),
    space.connect(2, { input: { filesAfter: ahead } }),
  ];
  await vi.waitFor(() =>
    expect(devices.every((device) => device.isCaughtUp())).toBe(true)
  );
  await settle(400);
  const reads = vi.spyOn(
    NodeUpdatesSynchronizer.prototype as unknown as Reads,
    'readItems'
  );
  await space.createPage();
  await space.publish();
  // The files that the second one leaves out are all behind it already.
  expect(reads).toHaveBeenCalledTimes(2);
});

it.each([
  [0, 1],
  [1, 0],
])(
  'reads again when a read failed for %i, and lets %i go on',
  async (failing, other) => {
    const space = await createSpace(2);
    const devices = [
      space.connect(0),
      space.connect(1, { input: { archives: true } }),
    ];
    await vi.waitFor(() =>
      expect(devices.every((device) => device.isCaughtUp())).toBe(true)
    );
    await settle(400);
    // They are read for in the order in which they came to wait, which differs.
    const reads = NodeUpdatesSynchronizer.prototype as unknown as Reads;
    const readItems = reads.readItems;
    let fails = true;
    vi.spyOn(reads, 'readItems').mockImplementation(async function (
      this: NodeUpdatesSynchronizer
    ) {
      if (fails && this.user.userId === space.members[failing]!.user.id) {
        fails = false;
        throw new Error('lost');
      }
      return readItems.call(this);
    });
    await space.createPage();
    await space.publish();
    expect(devices[other]!.received.at(-1)!.items).toHaveLength(1);
    // No other event follows.
    const all = await space.allRevisions();
    await vi.waitFor(
      () => expect(devices[failing]!.revisions).toEqual(all),
      3_000
    );
  }
);

it('sends the states with the updates to those who ask for them', async () => {
  const space = await createSpace(3);
  const devices = [
    space.connect(0, { withStates: true }),
    space.connect(1, { withStates: true }),
    space.connect(2),
  ];
  await vi.waitFor(() =>
    expect(devices.every((device) => device.isCaughtUp())).toBe(true)
  );
  await settle(400);

  const order: string[] = [];
  const prototype = NodeUpdatesSynchronizer.prototype as unknown as Reads;
  const { readItems } = prototype;
  vi.spyOn(prototype, 'readItems').mockImplementation(async function (
    this: Reads
  ) {
    const items = await readItems.call(this);
    if (items.length > 0) order.push('updates');
    return items;
  });
  const { readStates } = nodeStates;
  vi.spyOn(nodeStates, 'readStates').mockImplementation(async (...args) => {
    order.push('states');
    return readStates(...args);
  });
  const { findSyncReaders } = groups;
  vi.spyOn(groups, 'findSyncReaders').mockImplementation(async (...args) => {
    if (order.length === 2) order.push('access');
    return findSyncReaders(...args);
  });

  const page = await space.createPage();
  await space.publish();
  // All three share one read of the updates, and two of them one of the states.
  expect(order).toEqual(['updates', 'states', 'access']);
  const [first, second, third] = devices.map(
    ({ received }) => received.at(-1)!
  );
  expect(first!.states).toEqual([
    {
      id: page,
      revision: first!.items[0]!.cursor,
      state: expect.any(String),
    },
  ]);
  expect(second!.states).toEqual(first!.states);
  expect(third!.items).toEqual(first!.items);
  expect(third).not.toHaveProperty('states');
});

it('leaves out states that do not fit, and those of another Space', async () => {
  const space = await createSpace(1);
  const elsewhere = await createSpaceNode({
    workspaceId: space.workspace.id,
    userId: space.members[0]!.user.id,
  });
  const pages: string[] = [];
  for (const length of [450_000, 450_000, 1, 1]) {
    const nodeId = await space.createPage();
    pages.push(nodeId);
    await updateNode({
      nodeId,
      userId: space.members[0]!.user.id,
      workspaceId: space.workspace.id,
      updater: (attributes) =>
        attributes.type === 'page'
          ? { ...attributes, name: 'a'.repeat(length) }
          : null,
    });
  }
  // Moved after its updates were read.
  await database
    .updateTable('nodes')
    .set({ root_id: elsewhere })
    .where('id', '=', pages[3]!)
    .execute();

  const device = space.connect(0, { withStates: true });
  await vi.waitFor(() => expect(device.isCaughtUp()).toBe(true));
  expect(device.revisions).toEqual(await space.allRevisions());
  expect(device.received[0]!.states!.map(({ id }) => id)).toEqual([
    space.rootId,
    pages[0],
    pages[2],
  ]);
});

it.each(['admin', 'editor', 'collaborator', 'viewer', 'none'] as const)(
  'agrees with the check for one person about the role %s',
  async (role) => {
    const space = await createSpace(2);
    const { user } = space.members[1]!;
    await updateNode({
      nodeId: space.rootId,
      userId: space.members[0]!.user.id,
      workspaceId: space.workspace.id,
      updater: (attributes) => {
        if (attributes.type !== 'space') return null;
        if (role === 'none') delete attributes.collaborators[user.id];
        else attributes.collaborators[user.id] = role;
        return attributes;
      },
    });
    const { rootId, workspace } = space;
    const found = await groups.findSyncReaders(workspace.id, rootId, rootId, [
      user.id,
      user.id,
      'unknown',
    ]);
    const single = await groups.getRootSyncAccess(
      workspace.id,
      user.id,
      rootId
    );
    expect(found.get(user.id) ?? false).toBe(single);
    expect(found.has('unknown')).toBe(false);

    await database
      .updateTable('users')
      .set({ role: 'none' })
      .where('id', '=', user.id)
      .execute();
    expect(
      (await groups.findSyncReaders(workspace.id, rootId, rootId, [user.id]))
        .size
    ).toBe(0);
  }
);
