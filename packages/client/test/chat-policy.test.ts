import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, sql, SqliteDialect } from 'kysely';
import { expect, it } from 'vitest';

import { cachedNodeOutsideChat } from '../src/lib/chat-policy';

it('hides cached chat subtrees before limiting the results', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const dialect = new SqliteDialect({
    database: async () => {
      throw new Error('This test uses the dialect only to compile SQL');
    },
  });
  const compiler = new Kysely<unknown>({ dialect });
  try {
    sqlite.exec(`
      create table nodes(id text primary key, parent_id text, type text);
      insert into nodes values
        ('space', null, 'space'),
        ('direct-chat', null, 'chat'),
        ('channel', 'space', 'channel'),
        ('a-dm-page', 'direct-chat', 'page'),
        ('b-channel-page', 'channel', 'page'),
        ('c-nested-record', 'b-channel-page', 'record'),
        ('d-orphan', 'missing', 'page'),
        ('e-cycle', 'e-cycle', 'page'),
        ('f-page', 'space', 'page'),
        ('g-page-comment', 'f-page', 'message');
    `);
    const query = sql`
      select n.id from nodes n
      where n.type in ('page', 'record', 'message')
        and ${cachedNodeOutsideChat(sql.ref('n.id'))}
      order by n.id limit 2
    `.compile(compiler);
    expect(
      sqlite.prepare(query.sql).all(...(query.parameters as SQLInputValue[]))
    ).toEqual([{ id: 'f-page' }, { id: 'g-page-comment' }]);
    expect(
      sqlite.prepare('select count(*) as count from nodes').get()?.count
    ).toBe(10);
  } finally {
    sqlite.close();
    await compiler.destroy();
  }
});
