import { DatabaseSync } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';
import { expect, it } from 'vitest';

import { UserStatus } from '@colanode/core';

import { UserSearchQueryHandler } from '../src/handlers/queries/users/user-search';

const build = () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY, email TEXT, name TEXT, avatar TEXT,
      custom_name TEXT, custom_avatar TEXT, role TEXT, status INTEGER,
      created_at TEXT, updated_at TEXT, revision TEXT);
  `);
  const insert = db.prepare(
    'INSERT INTO users (id, email, name, custom_name, role, status) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const { Active, Removed } = UserStatus;
  insert.run('aya', 'aya@example.com', 'Aya', null, 'guest', Active);
  insert.run('ben', 'ben@example.com', 'Ben', 'Ayaka', 'admin', Active);
  insert.run('out', 'aya.out@example.com', 'Aya Out', null, 'none', Active);
  insert.run('off', 'aya.off@example.com', 'Aya Off', null, 'guest', Removed);
  const database = new Kysely({
    dialect: new SqliteDialect({
      database: {
        close: () => db.close(),
        prepare: (sql: string) => {
          const statement = db.prepare(sql);
          return {
            reader: true,
            all: (parameters: readonly unknown[]) =>
              statement.all(...(parameters as string[])),
          };
        },
      } as never,
    }),
  });
  return new UserSearchQueryHandler({
    getWorkspace: () => ({ database }),
  } as never);
};

const search = async (searchQuery: string, forInvitation?: boolean) =>
  (
    await build().handleQuery({
      type: 'user.search',
      userId: 'me',
      searchQuery,
      exclude: [],
      forInvitation,
    })
  )
    .map(({ id }) => id)
    .sort();

it('offers only current members to invite, by name or email', async () => {
  expect(await search('', true)).toEqual(['aya', 'ben']);
  expect(await search('aya', true)).toEqual(['aya', 'ben']);
  expect(await search('ben@', true)).toEqual(['ben']);
});

it('keeps finding former members where they may still be named', async () => {
  expect(await search('aya')).toEqual(['aya', 'off', 'out']);
  expect(await search('')).toEqual(['aya', 'ben', 'off', 'out']);
});
