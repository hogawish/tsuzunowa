import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect, sql } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { eventBus } from '@colanode/client/lib/event-bus';
import { MetadataService } from '@colanode/client/services/metadata-service';
import { FileAheadService } from '@colanode/client/services/workspaces/file-ahead-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { generateId, IdType } from '@colanode/core';
import type { SynchronizerInputMessage } from '@colanode/core';

const build = () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (args) => statement.run(...(args as SQLInputValue[])),
            all: (args) => statement.all(...(args as SQLInputValue[])),
            iterate: (args) => statement.iterate(...(args as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const send = vi.fn((_message: SynchronizerInputMessage) => true);
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: {
      id: 'account',
      app: {},
      socket: { isConnected: () => true, send },
    },
    workspace: { name: 'Synthetic' },
  } as unknown as WorkspaceService;
  return { database, send, workspace };
};

it('releases other roots after one minute on a server that never reports completion', () => {
  const noop = () => {};
  const service = new SyncService({
    users: { syncServerUser: noop, lacksContactDetails: async () => false },
    collaborations: { syncServerCollaboration: noop },
    nodes: {
      syncServerNodeUpdate: noop,
      syncServerNodeDelete: noop,
      restoreMissedDeletions: noop,
    },
    nodeInteractions: { syncServerNodeInteraction: noop },
    nodeReactions: { syncServerNodeReaction: noop },
    documents: { syncServerDocumentUpdate: noop },
  } as unknown as WorkspaceService);
  const subject = service as unknown as {
    prioritizeRoot: (id: string) => void;
    rootSynchronizers: Map<string, { nodeUpdates: object }>;
  };
  const background = { resume: vi.fn(), defer: vi.fn(), caughtUp: false };
  subject.rootSynchronizers.set('active', {
    nodeUpdates: { resume: vi.fn(), caughtUp: false },
  });
  subject.rootSynchronizers.set('background', { nodeUpdates: background });
  vi.useFakeTimers();
  try {
    subject.prioritizeRoot('active');
    expect(background.defer).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(59_999);
    expect(background.resume).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(background.resume).toHaveBeenCalledOnce();
  } finally {
    subject.rootSynchronizers.clear();
    service.destroy();
    vi.useRealTimers();
  }
});

it('a deferred stream asks for nothing until it is let go', async () => {
  const { database, send, workspace } = build();
  const rootId = generateId(IdType.Space);
  const synchronizer = new Synchronizer(
    workspace,
    { type: 'node.updates', rootId },
    'test.node.updates',
    async () => {}
  );
  try {
    const migration = await new Migrator({
      db: database,
      provider: { getMigrations: async () => workspaceDatabaseMigrations },
    }).migrateToLatest();
    expect(migration.error).toBeUndefined();

    // Deferred before it ever starts: the reader is on another root.
    synchronizer.defer();
    await synchronizer.init();
    expect(send).not.toHaveBeenCalled();

    // Let go: it picks up by itself, without waiting for the next ping.
    synchronizer.resume();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.lastCall![0]).toMatchObject({ notifyCaughtUp: true });

    // Letting go twice does not ask twice.
    synchronizer.resume();
    expect(send).toHaveBeenCalledTimes(1);

    // Nothing left to read, so the root counts as caught up.
    const caughtUpChanges: boolean[] = [];
    synchronizer.onCaughtUpChange = (value) => caughtUpChanges.push(value);
    expect(synchronizer.caughtUp).toBe(false);
    expect(synchronizer.readingFirst).toBe(true);
    eventBus.publish({
      type: 'account.connection.message.received',
      accountId: 'account',
      message: {
        type: 'synchronizer.output',
        id: send.mock.lastCall![0].id,
        userId: workspace.userId,
        items: [],
      },
    });
    await (synchronizer as unknown as { processing: Promise<void> }).processing;
    expect(synchronizer.caughtUp).toBe(true);
    expect(synchronizer.readingFirst).toBe(false);
    // Reported once, so the reader is told the space is complete.
    expect(caughtUpChanges).toEqual([true]);
    // And it does not turn around and ask again: that would be a loop.
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    synchronizer.destroy();
    await database.destroy();
  }
});

it('repairs revoked pending roots and orders delayed writes, removal and re-grant per workspace', async () => {
  const { database, workspace } = build();
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();
  await sql`CREATE TABLE metadata (namespace TEXT, key TEXT, value TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY(namespace,key))`.execute(
    database
  );
  const metadata = new MetadataService({ database } as never);
  Object.assign(workspace.account, {
    server: { takesBodies: true, server: { attributes: {} } },
  });
  Object.assign(workspace.account.app, {
    metadata,
    database,
    meta: { type: 'desktop' },
  });
  const active = new Set([
    'pending',
    'other',
    'legacy',
    'disconnected',
    'interrupted',
    'warm',
  ]);
  const noop = async () => {};
  Object.assign(workspace, {
    users: { syncServerUser: noop, lacksContactDetails: async () => false },
    collaborations: {
      syncServerCollaboration: noop,
      getActiveCollaborations: () =>
        [...active].map((node_id) => ({ node_id })),
      getCollaboration: (id: string) =>
        active.has(id) ? { node_id: id } : undefined,
    },
    nodes: {
      syncServerNodeUpdate: noop,
      syncServerNodeDelete: noop,
      restoreMissedDeletions: noop,
    },
    nodeInteractions: { syncServerNodeInteraction: noop },
    nodeReactions: { syncServerNodeReaction: noop },
    documents: { syncServerDocumentUpdate: noop },
  });
  const fetchRoot = vi.fn();
  Object.assign(workspace, {
    rootAhead: { fetch: fetchRoot, invalidate: async () => {} },
  });
  const service = new SyncService(workspace);
  const roots = (
    service as unknown as {
      rootSynchronizers: Map<
        string,
        { nodeUpdates: { onCaughtUpChange: (ready: boolean) => void } }
      >;
    }
  ).rootSynchronizers;
  const read = async (key: string) =>
    (await metadata.get('sync.root', key))?.value;
  const initial = async (key: string) =>
    (await metadata.get('sync.root.initial', 'member.' + key))?.value;
  const event = (
    type: 'collaboration.created' | 'collaboration.deleted',
    nodeId: string
  ) =>
    eventBus.publish({
      type,
      nodeId,
      workspace: {
        userId: 'member',
        workspaceId: 'workspace',
        accountId: 'account',
      },
    });
  try {
    for (const key of ['member.revoked', 'member.pending', 'member2.revoked'])
      await metadata.set('sync.root', key, false);
    await metadata.set('sync.root', 'member.complete', true);
    for (const root of ['legacy', 'disconnected', 'interrupted', 'warm']) {
      await database
        .insertInto('cursors')
        .values({
          key: root + '.node.updates',
          value: '42',
          created_at: new Date().toISOString(),
        })
        .execute();
      await metadata.set('sync.root', 'member.' + root, root === 'legacy');
    }
    await metadata.set('sync.root.initial', 'member.interrupted', false);
    await metadata.set('sync.root.initial', 'member.warm', true);
    await metadata.set('sync.root.initial', 'member2.pending', true);
    await service.init();
    expect(await initial('pending')).toBe('false');
    expect(await initial('legacy')).toBe('true');
    expect(await initial('disconnected')).toBeUndefined();
    expect(await initial('interrupted')).toBe('false');
    expect(await initial('warm')).toBe('true');
    // Only what was not read to the end is asked for ahead, and one left
    // halfway still counts as being read for the first time.
    expect(new Set(fetchRoot.mock.calls.map(([id]) => id))).toEqual(
      new Set(['pending', 'other', 'disconnected', 'interrupted'])
    );
    expect(service.isReadingFirst('interrupted')).toBe(true);
    expect(service.isReadingFirst('warm')).toBe(false);
    expect(service.isReadingFirst('disconnected')).toBe(false);
    const progress = roots.get('interrupted')!.nodeUpdates.onCaughtUpChange;
    progress(true);
    await vi.waitFor(async () =>
      expect(await read('member.interrupted')).toBe('true')
    );
    progress(false);
    await vi.waitFor(async () =>
      expect(await read('member.interrupted')).toBe('false')
    );
    expect(await initial('interrupted')).toBe('true');
    expect(await initial('other')).toBe('false');
    expect(
      (await metadata.get('sync.root.initial', 'member2.pending'))?.value
    ).toBe('true');
    const legacy = roots.get('disconnected')!.nodeUpdates.onCaughtUpChange;
    legacy(true);
    await vi.waitFor(async () =>
      expect(await initial('disconnected')).toBe('true')
    );
    await vi.waitFor(async () =>
      expect(await read('member.disconnected')).toBe('true')
    );
    expect(await read('member.revoked')).toBeUndefined();
    expect(await read('member2.revoked')).toBe('false');
    expect(await read('member.complete')).toBe('true');
    expect(await read('member.pending')).toBe('false');
    await metadata.set('sync.root', 'member.orphan', false);
    await service.revokeRoot('orphan');
    expect(await read('member.orphan')).toBeUndefined();
    const old = roots.get('pending')!.nodeUpdates.onCaughtUpChange;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const set = metadata.set.bind(metadata);
    const spy = vi
      .spyOn(metadata, 'set')
      .mockImplementationOnce(async (...args) => {
        await held;
        await set(...args);
      });
    old(false);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    active.delete('pending');
    const revoked = service.revokeRoot('pending');
    release();
    await revoked;
    expect(await initial('pending')).toBeUndefined();
    old(false);
    expect(await read('member.pending')).toBeUndefined();
    expect(await read('member.other')).toBe('false');
    active.add('pending');
    fetchRoot.mockClear();
    event('collaboration.created', 'pending');
    expect(fetchRoot).toHaveBeenCalledExactlyOnceWith('pending');
    await vi.waitFor(async () =>
      expect(await read('member.pending')).toBe('false')
    );
    expect(await initial('pending')).toBe('false');
    old(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await read('member.pending')).toBe('false');
    const remove = metadata.delete.bind(metadata);
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deletes = vi
      .spyOn(metadata, 'delete')
      .mockImplementationOnce(async (...args) => {
        await blocked;
        await remove(...args);
      });
    active.delete('pending');
    event('collaboration.deleted', 'pending');
    await vi.waitFor(() => expect(deletes).toHaveBeenCalled());
    active.add('pending');
    event('collaboration.created', 'pending');
    release();
    await vi.waitFor(() =>
      expect(
        spy.mock.calls.filter(
          ([ns, k]) => ns === 'sync.root' && k === 'member.pending'
        ).length
      ).toBeGreaterThanOrEqual(3)
    );
    await vi.waitFor(async () =>
      expect(await read('member.pending')).toBe('false')
    );
    roots.get('pending')!.nodeUpdates.onCaughtUpChange(true);
    await vi.waitFor(async () =>
      expect(await read('member.pending')).toBe('true')
    );
    expect(await initial('pending')).toBe('true');
    active.delete('pending');
    event('collaboration.deleted', 'pending');
    await vi.waitFor(async () =>
      expect(await read('member.pending')).toBeUndefined()
    );
    await vi.waitFor(async () =>
      expect(await initial('pending')).toBeUndefined()
    );
    active.add('pending');
    event('collaboration.created', 'pending');
    await vi.waitFor(async () =>
      expect(await initial('pending')).toBe('false')
    );
    expect(await read('member.other')).toBe('false');
  } finally {
    service.destroy();
    await database.destroy();
  }
});

it('leaves files out only of spaces that begin here, with a position of their own', async () => {
  const { database, send, workspace } = build();
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();
  const active = new Set(['fresh', 'begun', 'lost']);
  const noop = async () => {};
  const metadata = { get: noop, set: noop, delete: noop };
  const get = vi.fn(() => ({
    json: async () => {
      // Access to one of the spaces ends while the position is asked for.
      active.delete('lost');
      return { revision: '70' };
    },
  }));
  Object.assign(workspace.account, {
    client: { get },
    server: { server: { attributes: { filesOnOpen: true } } },
  });
  Object.assign(workspace.account.app, {
    metadata,
    database,
    meta: { type: 'web' },
  });
  Object.assign(workspace, {
    users: { syncServerUser: noop, lacksContactDetails: async () => false },
    collaborations: {
      syncServerCollaboration: noop,
      getActiveCollaborations: () =>
        [...active].map((node_id) => ({ node_id })),
      getCollaboration: (id: string) =>
        active.has(id) ? { node_id: id } : undefined,
    },
    nodes: {
      syncServerNodeUpdate: noop,
      syncServerNodeDelete: noop,
      restoreMissedDeletions: noop,
    },
    nodeInteractions: { syncServerNodeInteraction: noop },
    nodeReactions: { syncServerNodeReaction: noop },
    documents: { syncServerDocumentUpdate: noop },
    fileAhead: new FileAheadService(workspace),
  });
  const setCursor = (key: string, value: string) =>
    database
      .insertInto('cursors')
      .values({ key, value, created_at: new Date().toISOString() })
      .execute();
  await setCursor('begun.node.updates', '42');
  await setCursor('fresh.files.node.updates', '30');
  const service = new SyncService(workspace);
  const start = (rootId: string) =>
    (
      service as unknown as {
        initRootSynchronizers: (rootId: string) => Promise<void>;
      }
    ).initRootSynchronizers(rootId);
  try {
    // Asked for twice at once, as a start and an event can do.
    await Promise.all([
      start('lost'),
      start('fresh'),
      start('fresh'),
      start('begun'),
    ]);
    const asked = send.mock.calls
      .map(([message]) => message)
      .filter((message) => message.input.type === 'node.updates')
      .map(({ input, cursor }) => ({ input, cursor }));
    expect(asked).toHaveLength(2);
    expect(asked).toContainEqual({
      input: { type: 'node.updates', rootId: 'fresh', filesAfter: '70' },
      cursor: '30',
    });
    expect(asked).toContainEqual({
      input: { type: 'node.updates', rootId: 'begun' },
      cursor: '42',
    });
    // No stream of a space is set up and then left alone.
    const { rootSynchronizers } = service as unknown as {
      rootSynchronizers: Map<string, object>;
    };
    const types = Object.values(rootSynchronizers.get('fresh')!).flatMap(
      (stream) =>
        stream instanceof Synchronizer
          ? [(stream as unknown as { input: { type: string } }).input.type]
          : []
    );
    expect(types).toContain('record.results');
    expect(
      send.mock.calls.flatMap(([{ input }]) =>
        'rootId' in input && input.rootId === 'fresh' ? [input.type] : []
      )
    ).toEqual(expect.arrayContaining(types));
    expect(service.leavesOutFiles('fresh')).toBe(true);
    expect(service.leavesOutFiles('begun')).toBe(false);
    expect(service.leavesOutAnyFiles()).toBe(true);
  } finally {
    service.destroy();
    await database.destroy();
  }
});
