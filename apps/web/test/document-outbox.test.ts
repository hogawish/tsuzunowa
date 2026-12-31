import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';
import { expect, it, vi } from 'vitest';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { DocumentOutboxGetQueryHandler } from '@colanode/client/handlers/queries/documents/document-outbox-get';
import { eventBus } from '@colanode/client/lib/event-bus';
import type { AppService } from '@colanode/client/services/app-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { MutationStatus } from '@colanode/core';

it('keeps edits queued on failure, reports affected documents, and clears pending status on acknowledgment', async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(
    `CREATE TABLE mutations(id PRIMARY KEY,type,data,created_at,retries);
     CREATE TABLE undone_changes(id PRIMARY KEY,data,created_at)`
  );
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (values) => statement.run(...(values as SQLInputValue[])),
            all: (values) => statement.all(...(values as SQLInputValue[])),
            iterate: (values) =>
              statement.iterate(...(values as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const post = vi.fn((_url, { json }) => ({
    json: async () => ({
      results: json.mutations.map(({ id }: { id: string }) => ({
        id,
        status: MutationStatus.OK,
      })),
    }),
  }));
  const account = {
    token: '',
    server: { isAvailable: true, takesBodies: true },
    client: { post },
  };
  const workspace = {
    database,
    userId: 'editor',
    workspaceId: 'workspace',
    syncOpenDocuments: true,
    account,
    nodes: { settleNodeEdits: async () => true },
  } as unknown as WorkspaceService;
  const service = new MutationService(workspace);
  const status = new DocumentOutboxGetQueryHandler({
    getWorkspace: () => workspace,
  } as unknown as AppService);
  const events = vi.fn();
  const subscription = eventBus.subscribe(events);
  try {
    const insert = sqlite.prepare('INSERT INTO mutations VALUES(?,?,?,?,0)');
    insert.run('01', 'document.update', '{"documentId":"kept"}', '2026-01-01');
    insert.run(
      '02',
      'document.update',
      '{"documentId":"deleted"}',
      '2026-01-01'
    );
    insert.run('03', 'node.delete', '{"nodeId":"deleted"}', '2026-01-01');
    const input = {
      type: 'document.outbox.get' as const,
      documentId: 'kept',
      userId: 'editor',
    };
    expect(await status.handleQuery(input)).toBe(true);
    expect(await service.sync()).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(await status.handleQuery(input)).toBe(true);
    account.token = 'renewed-test-session';
    post.mockImplementationOnce(() => ({
      json: async () => ({
        results: [{ id: '01', status: MutationStatus.INTERNAL_SERVER_ERROR }],
      }),
    }));
    expect(await service.sync()).toBe(false);
    expect(await status.handleQuery(input)).toBe(true);
    expect(events).toHaveBeenCalledWith({
      type: 'document.outbox.failed',
      userId: 'editor',
      updates: [{ documentId: 'kept', mutationId: '01' }],
    });
    expect(await service.sync()).toBe(true);
    const [, { json }] = post.mock.calls[0]!;
    expect(json.mutations.map(({ id }: { id: string }) => id)).toEqual([
      '01',
      '03',
    ]);
    expect(await status.handleQuery(input)).toBe(false);
    expect(events).toHaveBeenCalledWith({
      type: 'document.outbox.changed',
      userId: 'editor',
      documentIds: ['kept'],
      syncedMutationIds: ['01'],
    });
  } finally {
    eventBus.unsubscribe(subscription);
    await database.destroy();
  }
});
