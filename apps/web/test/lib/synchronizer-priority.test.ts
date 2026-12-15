import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { eventBus } from '@colanode/client/lib/event-bus';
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
    users: { syncServerUser: noop },
    collaborations: { syncServerCollaboration: noop },
    nodes: { syncServerNodeUpdate: noop, syncServerNodeDelete: noop },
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
    // Reported once, so the reader is told the space is complete.
    expect(caughtUpChanges).toEqual([true]);
    // And it does not turn around and ask again: that would be a loop.
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    synchronizer.destroy();
    await database.destroy();
  }
});
