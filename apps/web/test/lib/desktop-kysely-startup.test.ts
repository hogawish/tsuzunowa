import { expect, it, vi } from 'vitest';

import { DesktopKyselyService } from '../../../desktop/src/main/kysely-service';

const database = vi.hoisted(() => ({ pragma: vi.fn(), close: vi.fn() }));
vi.mock('better-sqlite3', () => ({
  default: function SQLite() {
    return database;
  },
}));
vi.mock('fs', () => ({
  default: { existsSync: () => true },
}));

it('closes a database that opened but failed to configure its journal before the service could receive it', () => {
  database.pragma.mockImplementationOnce(() => {
    throw new Error('invalid database');
  });
  expect(() =>
    new DesktopKyselyService().build({
      path: 'dummy/workspace.db',
      readonly: false,
    })
  ).toThrow('invalid database');
  expect(database.close).toHaveBeenCalledTimes(1);
});
