import { expect, it, vi } from 'vitest';

import {
  SqliteWasmDialect,
  WebKyselyService,
} from '../../src/services/kysely-service';

const openDatabase = async () => {
  const exec = vi.fn();
  const service = new WebKyselyService();
  vi.spyOn(service, 'buildPool').mockResolvedValue({
    OpfsSAHPoolDb: class {
      public exec = exec;
    },
  } as never);

  const driver = new SqliteWasmDialect(service, {
    path: 'workspaces/workspace.db',
    readonly: false,
  }).createDriver();

  await driver.init();
  return exec;
};

it('reuses one rollback journal instead of one per transaction', async () => {
  const exec = await openDatabase();

  // On the default setting the journal file is created and deleted around
  // every write transaction. The initial sync applies one node per
  // transaction, so that file is created and deleted thousands of times.
  expect(exec).toHaveBeenCalledWith('PRAGMA journal_mode = PERSIST;');
});

it('does not flush the journal to storage on every commit', async () => {
  const exec = await openDatabase();

  expect(exec).toHaveBeenCalledWith('PRAGMA synchronous = OFF;');
});

it('sets both before anything can write to the database', async () => {
  const exec = await openDatabase();

  expect(exec.mock.calls.map((call) => call[0]).slice(0, 2)).toEqual([
    'PRAGMA journal_mode = PERSIST;',
    'PRAGMA synchronous = OFF;',
  ]);
});
