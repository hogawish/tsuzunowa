import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it, onTestFinished, vi } from 'vitest';

import { KeptValueService } from './kept-value-service';
import type { WorkspaceService } from './workspace-service';
import { workspaceDatabaseMigrations } from '../../databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '../../databases/workspace/schema';
import { eventBus } from '../../lib/event-bus';
import type { PlaceValue } from '../../types/kept-values';
import type { LocalNode } from '../../types/nodes';

const setup = async () => {
  const sqlite = new DatabaseSync(':memory:');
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
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  if (migration.error) throw migration.error;
  const service = new KeptValueService({
    database,
    userId: 'me',
  } as unknown as WorkspaceService);
  await service.init();
  onTestFinished(async () => {
    service.destroy();
    await database.destroy();
  });
  const keep = async (
    place: string,
    base: PlaceValue,
    mine: PlaceValue,
    nodeId = 'row'
  ) => {
    await database
      .transaction()
      .execute((trx) => service.keep(trx, { nodeId, place, base, mine }));
    await service.changed();
  };
  const update = (node: object, userId = 'me') =>
    eventBus.publish({
      type: 'node.updated',
      workspace: { workspaceId: 'workspace', userId, accountId: 'account' },
      node: { id: 'row', ...node } as LocalNode,
    });
  return { database, service, keep, update };
};

const number = (value: number) => ({ type: 'number' as const, value });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

it('keeps the latest value of a place, and what was there at first', async () => {
  const { service, keep } = await setup();
  await keep('count', number(1), number(2));
  await keep('count', number(3), null);
  await keep('name', 'Before', 'Mine');
  expect(await service.list()).toMatchObject([
    { nodeId: 'row', place: 'count', base: number(1), mine: null },
    { nodeId: 'row', place: 'name', base: 'Before', mine: 'Mine' },
  ]);
});

it('keeps nothing when the value was not given up after all', async () => {
  const { database, service } = await setup();
  await expect(
    database.transaction().execute(async (trx) => {
      await service.keep(trx, {
        nodeId: 'row',
        place: 'name',
        base: 'Before',
        mine: 'Mine',
      });
      throw new Error('stopped');
    })
  ).rejects.toThrow('stopped');
  expect(await service.list()).toEqual([]);
});

it('forgets a value as soon as it is what the place holds', async () => {
  const { service, keep, update } = await setup();
  await keep('count', number(1), number(2));
  await keep('note', { type: 'text', value: 'Before' }, null);
  await keep('name', 'Before', 'Mine');

  const row = { type: 'record', name: 'Theirs' };
  const note = { type: 'text', value: 'Theirs' };
  update({ ...row, fields: { count: number(5), note } });
  update({ ...row, name: 'Mine', fields: {} }, 'somebody');
  await settle();
  expect(await service.list()).toHaveLength(3);

  update({ ...row, fields: { count: number(2), note } });
  await vi.waitFor(async () =>
    expect((await service.list()).map(({ place }) => place)).toEqual([
      'note',
      'name',
    ])
  );
  update({ ...row, name: 'Mine', fields: { count: number(2) } });
  await vi.waitFor(async () => expect(await service.list()).toEqual([]));
});

it('does not forget a value that was kept since the choice was shown', async () => {
  const { service, keep } = await setup();
  await keep('name', 'Before', 'First');
  const [shown] = await service.list();
  await settle();
  await keep('name', 'Before', 'Second');
  await service.forget(shown!);
  const [kept] = await service.list();
  expect(kept).toMatchObject({ mine: 'Second' });
  await service.forget(kept!);
  expect(await service.list()).toEqual([]);
});
