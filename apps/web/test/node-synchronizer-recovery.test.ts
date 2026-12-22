import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { eventBus } from '@colanode/client/lib/event-bus';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import { Synchronizer } from '@colanode/client/services/workspaces/synchronizer';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { generateId, IdType, pageAttributesSchema } from '@colanode/core';
import type { SynchronizerInputMessage } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

it.each([false, true])(
  'restarts from the last committed node after a failed item (batched=%s)',
  async (batched) => {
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
              iterate: (args) =>
                statement.iterate(...(args as SQLInputValue[])),
            };
          },
          close: () => sqlite.close(),
        },
      }),
    });
    const send = vi.fn((_message: SynchronizerInputMessage) => true);
    const checkCountersForCreatedNode = vi.fn(async () => {});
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
      // A server that hands a node state back on request.
      fetchesNodeStates: true,
      nodeCounters: { checkCountersForCreatedNode },
    } as unknown as WorkspaceService;
    const nodes = new NodeService(workspace);
    const rootId = generateId(IdType.Space);
    const start = () => {
      const stream = new Synchronizer(
        workspace,
        { type: 'node.updates', rootId },
        'test.node.updates',
        (data) => nodes.syncServerNodeUpdate(data)
      );
      if (batched) {
        stream.onApplyBatch = (updates, canContinue) =>
          nodes.trySyncServerNodeCreateBatch(updates, canContinue);
      }
      return stream;
    };
    const items = ['1', '2', '3'].map((cursor) => {
      const ydoc = new YDoc();
      ydoc.update(pageAttributesSchema, {
        type: 'page',
        name: cursor,
        parentId: rootId,
      });
      return {
        cursor,
        data: {
          id: generateId(IdType.Update),
          nodeId: generateId(IdType.Page),
          rootId,
          workspaceId: workspace.workspaceId,
          createdBy: 'author',
          createdAt: '2026-12-12T00:00:00.000Z',
          revision: cursor,
          data: encodeState(ydoc.getState()),
          mergedUpdates: null,
        },
      };
    });
    let synchronizer: ReturnType<typeof start> | undefined;
    const published: string[] = [];
    const subscription = eventBus.subscribe((event) => {
      if (event.type === 'node.created') published.push(event.node.id);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const migration = await new Migrator({
        db: database,
        provider: { getMigrations: async () => workspaceDatabaseMigrations },
      }).migrateToLatest();
      expect(migration.error).toBeUndefined();
      const failedId = items[1]!.data.nodeId;
      sqlite.exec(`CREATE TRIGGER reject_middle_node BEFORE INSERT ON nodes
      WHEN NEW.id = '${failedId}' BEGIN SELECT RAISE(ABORT, 'Synthetic failure'); END;`);
      const receive = async () => {
        eventBus.publish({
          type: 'account.connection.message.received',
          accountId: 'account',
          message: {
            type: 'synchronizer.output',
            id: send.mock.lastCall![0].id,
            userId: workspace.userId,
            items,
          },
        });
        await (synchronizer as unknown as { processing: Promise<void> })
          .processing;
      };
      const persistedCursor = () =>
        sqlite
          .prepare('SELECT CAST(value AS TEXT) AS cursor FROM cursors')
          .get()?.cursor;
      const persistedNodes = async () =>
        (
          await database
            .selectFrom('nodes')
            .select('id')
            .orderBy('server_revision')
            .execute()
        ).map(({ id }) => id);

      synchronizer = start();
      await synchronizer.init();
      await receive();
      expect(persistedCursor()).toBe('1');
      expect(await persistedNodes()).toEqual([items[0]!.data.nodeId]);
      expect(published).toEqual([items[0]!.data.nodeId]);
      await synchronizer.close();

      sqlite.exec('DROP TRIGGER reject_middle_node');
      if (!batched) {
        checkCountersForCreatedNode.mockRejectedValueOnce(
          new Error('Synthetic post-commit error')
        );
      }
      synchronizer = start();
      await synchronizer.init();
      expect(send.mock.lastCall?.[0].cursor).toBe('1');
      await receive();
      expect(persistedCursor()).toBe('3');
      expect(await persistedNodes()).toEqual(
        items.map(({ data }) => data.nodeId)
      );
      const recovered = await database
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', failedId)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(recovered.attributes)).toMatchObject({ name: '2' });
      // A node that arrived from the server keeps no CRDT state here.
      expect(
        await database.selectFrom('node_states').selectAll().execute()
      ).toEqual([]);
      await receive();
      expect(await persistedNodes()).toEqual(
        items.map(({ data }) => data.nodeId)
      );
      expect(published).toEqual(items.map(({ data }) => data.nodeId));
    } finally {
      await synchronizer?.close();
      eventBus.unsubscribe(subscription);
      warn.mockRestore();
      await database.destroy();
    }
  }
);
