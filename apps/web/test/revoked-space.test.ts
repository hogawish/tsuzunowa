import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { CollaborationService } from '@colanode/client/services/workspaces/collaboration-service';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type {
  SyncCollaborationData,
  SyncNodeTombstoneData,
} from '@colanode/core';

const at = '2026-01-01T00:00:00.000Z';
const access = (revision: string, deletedAt: string | null) =>
  ({
    nodeId: 'space',
    workspaceId: 'workspace',
    collaboratorId: 'member',
    role: 'editor',
    groupRole: null,
    createdBy: 'owner',
    updatedBy: null,
    createdAt: at,
    updatedAt: null,
    deletedAt,
    deletedBy: deletedAt && 'owner',
    revision,
  }) as SyncCollaborationData;

let database: Kysely<WorkspaceDatabaseSchema>;
let collaborations: CollaborationService;
let synchronizer: SyncService;
let workspace: WorkspaceService;
const removeNode = vi.fn(async ({ id }: { id: string }) => {
  await database.deleteFrom('nodes').where('id', '=', id).execute();
  await database
    .deleteFrom('collaborations')
    .where('node_id', '=', id)
    .execute();
});
const kept = async () =>
  (await database.selectFrom('nodes').select('id').orderBy('id').execute()).map(
    ({ id }) => id
  );

const removeTogether = vi.fn(
  async (_tombstones: SyncNodeTombstoneData[]): Promise<number> => 0
);

beforeEach(async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  database = new Kysely<WorkspaceDatabaseSchema>({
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
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();

  const handler = async () => undefined;
  const stub = {
    database,
    workspaceId: 'workspace',
    userId: 'member',
    accountId: 'account',
    account: {
      id: 'account',
      app: {
        metadata: { get: handler, set: handler, delete: handler },
      },
    },
    users: { syncServerUser: handler },
    nodes: {
      syncServerNodeUpdate: handler,
      syncServerNodeDelete: removeNode,
      // Nothing goes together here, which leaves each node to the above.
      trySyncServerNodeDeleteBatch: removeTogether,
      restoreMissedDeletions: handler,
    },
    nodeInteractions: { syncServerNodeInteraction: handler },
    nodeReactions: { syncServerNodeReaction: handler },
    documents: { syncServerDocumentUpdate: handler },
  };
  workspace = stub as unknown as WorkspaceService;
  collaborations = new CollaborationService(workspace);
  Object.assign(stub, { collaborations });
  synchronizer = new SyncService(workspace);
  Object.assign(stub, { synchronizer });
  // Granting access starts to read the space, which needs a server.
  vi.spyOn(
    synchronizer as unknown as { initRootSynchronizers: () => Promise<void> },
    'initRootSynchronizers'
  ).mockResolvedValue();

  await collaborations.syncServerCollaboration(access('1', null));
  for (const [id, parent, type] of [
    ['other', null, 'space'],
    ['page', 'space', 'page'],
    ['space', null, 'space'],
  ] as const)
    await database
      .insertInto('nodes')
      .values({
        id,
        root_id: parent ?? id,
        attributes: JSON.stringify({ type, name: id, parentId: parent ?? id }),
        created_at: at,
        created_by: 'owner',
        local_revision: '0',
        server_revision: '1',
      })
      .execute();
});

afterEach(async () => {
  vi.clearAllMocks();
  (
    synchronizer as unknown as { rootSynchronizers: Map<string, unknown> }
  ).rootSynchronizers.clear();
  synchronizer.destroy();
  await database.destroy();
});

it('removes a space from the device after its first read was completed', async () => {
  const stream = () => ({ delete: vi.fn(async () => undefined) });
  const root = {
    initialComplete: true,
    nodeUpdates: stream(),
    nodeInteractions: stream(),
    nodeReactions: stream(),
    nodeTombstones: stream(),
    documentUpdates: undefined,
  };
  (
    synchronizer as unknown as { rootSynchronizers: Map<string, unknown> }
  ).rootSynchronizers.set('space', root);

  await collaborations.syncServerCollaboration(access('2', at));
  expect(await kept()).toEqual(['other']);
  expect(collaborations.getActiveCollaborations()).toEqual([]);
  expect(root.nodeUpdates.delete).toHaveBeenCalledOnce();
  expect(root.nodeTombstones.delete).toHaveBeenCalledOnce();
});

it('finishes when the same change arrives again after a failure', async () => {
  removeNode.mockRejectedValueOnce(new Error('interrupted'));
  await expect(
    collaborations.syncServerCollaboration(access('2', at))
  ).rejects.toThrow('interrupted');
  await collaborations.syncServerCollaboration(access('2', at));
  expect(await kept()).toEqual(['other']);
});

it('finishes at the next start, unless access was given again', async () => {
  removeNode.mockRejectedValueOnce(new Error('interrupted'));
  await expect(
    collaborations.syncServerCollaboration(access('2', at))
  ).rejects.toThrow('interrupted');

  const restarted = new CollaborationService(workspace);
  await restarted.init();
  await restarted.syncServerCollaboration(access('3', null));
  await restarted.finishRevocations();
  expect(await kept()).toEqual(['other', 'page', 'space']);

  removeNode.mockRejectedValueOnce(new Error('interrupted'));
  await expect(
    restarted.syncServerCollaboration(access('4', at))
  ).rejects.toThrow('interrupted');
  const again = new CollaborationService(workspace);
  await again.init();
  await again.finishRevocations();
  expect(await kept()).toEqual(['other']);
});

it('removes what the space held together where that is possible', async () => {
  removeTogether.mockImplementationOnce(async (tombstones) => {
    for (const { id } of tombstones)
      await database.deleteFrom('nodes').where('id', '=', id).execute();
    return tombstones.length;
  });
  await collaborations.syncServerCollaboration(access('2', at));
  expect(removeTogether).toHaveBeenCalledOnce();
  expect(
    removeTogether.mock.lastCall![0].map(({ id, rootId }) => [id, rootId])
  ).toEqual([
    ['page', 'space'],
    ['space', 'space'],
  ]);
  expect(removeNode).not.toHaveBeenCalled();
  expect(await kept()).toEqual(['other']);
});
