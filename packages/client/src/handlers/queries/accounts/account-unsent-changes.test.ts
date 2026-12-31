import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, onTestFinished } from 'vitest';

import { AccountUnsentChangesQueryHandler } from './account-unsent-changes';
import { appDatabaseMigrations } from '../../../databases/app/migrations';
import type { AppDatabaseSchema } from '../../../databases/app/schema';
import { workspaceDatabaseMigrations } from '../../../databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '../../../databases/workspace/schema';
import type { AppService } from '../../../services/app-service';
import { UploadStatus } from '../../../types/files';

async function database<T>(migrations: typeof appDatabaseMigrations) {
  const sqlite = new DatabaseSync(':memory:');
  const db = new Kysely<T>({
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
  const migration = await new Migrator({
    db,
    provider: { getMigrations: async () => migrations },
  }).migrateToLatest();
  if (migration.error) throw migration.error;
  onTestFinished(() => db.destroy());
  return db;
}

it('counts unsent edits and files, and says when it cannot', async () => {
  const app = await database<AppDatabaseSchema>(appDatabaseMigrations);
  const workspace = await database<WorkspaceDatabaseSchema>(
    workspaceDatabaseMigrations
  );
  await app
    .insertInto('workspaces')
    .values({
      user_id: 'user-1',
      workspace_id: 'workspace-1',
      account_id: 'account-1',
      name: 'Workspace',
      role: 'owner',
      status: 1,
      created_at: new Date().toISOString(),
    })
    .execute();
  for (const [id, type] of [
    ['1', 'document.update'],
    ['2', 'node.create'],
    ['3', 'node.interaction.seen'],
  ]) {
    await workspace
      .insertInto('mutations')
      .values({
        id: id!,
        type: type as 'node.create',
        data: '{}',
        created_at: new Date().toISOString(),
        retries: 0,
      })
      .execute();
  }
  await workspace
    .insertInto('uploads')
    .values(
      [UploadStatus.Pending, UploadStatus.Failed, UploadStatus.Completed].map(
        (status, index) => ({
          file_id: `file-${index}`,
          status,
          retries: 0,
          progress: 0,
          created_at: new Date().toISOString(),
        })
      )
    )
    .execute();

  // The row of the second is no longer here, so nobody can choose it.
  await workspace
    .insertInto('nodes')
    .values({
      id: 'row',
      root_id: 'space',
      attributes: JSON.stringify({ type: 'record', name: 'Row' }),
      created_at: new Date().toISOString(),
      created_by: 'user-1',
      local_revision: '0',
      server_revision: '1',
    })
    .execute();
  await workspace
    .insertInto('kept_values')
    .values(
      ['row', 'gone'].map((node_id) => ({
        node_id,
        place: 'name',
        base: null,
        mine: '"Mine"',
        created_at: new Date().toISOString(),
      }))
    )
    .execute();

  let open = true;
  const handler = new AccountUnsentChangesQueryHandler({
    database: app,
    getWorkspace: () => (open ? { database: workspace } : null),
  } as unknown as AppService);
  const input = {
    type: 'account.unsent.changes' as const,
    accountId: 'account-1',
  };

  expect(await handler.handleQuery(input)).toEqual({
    edits: 2,
    files: 2,
    values: 1,
  });
  open = false;
  expect(await handler.handleQuery(input)).toBeNull();
});
