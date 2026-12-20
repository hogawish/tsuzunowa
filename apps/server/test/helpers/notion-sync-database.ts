import { randomUUID } from 'node:crypto';

import { PGlite } from '@electric-sql/pglite';
import { Kysely, type PostgresDialect } from 'kysely';
import postgres from 'pg';

import type { DatabaseSchema } from '@colanode/server/data/schema';
import { nodeCreateDialect } from '@colanode/server/lib/node-create-timing';

const url = process.env.NOTION_SYNC_TEST_POSTGRES_URL;
if (
  url &&
  url !== 'postgres://synthetic:synthetic-only@127.0.0.1:19492/notion_sync'
)
  throw Error('Unexpected synthetic PostgreSQL endpoint');
const schema = 'notion_sync_' + randomUUID().replaceAll('-', '');
const portable = url ? null : new PGlite();
const actual = url
  ? new postgres.Pool({
      connectionString: url,
      max: 1,
      options: '-c search_path=' + schema,
    })
  : null;
const secondary = url
  ? new postgres.Pool({
      connectionString: url,
      options: '-c search_path=' + schema,
    })
  : null;
if (actual) await actual.query('CREATE SCHEMA ' + schema);
export const concurrent = !!actual;
export const pg = {
  exec: (statement: string) =>
    actual ? actual.query(statement) : portable!.exec(statement),
  query: (statement: string, parameters: unknown[] = []) =>
    actual
      ? actual.query(statement, parameters)
      : portable!.query(statement, parameters),
};
export const raceQuery = async (
  statement: string,
  parameters: unknown[] = []
) => {
  if (!secondary) throw Error('Concurrent synthetic PostgreSQL required');
  return secondary.query(statement, parameters);
};
const client = {
  async query(sql: string, parameters: unknown[] = []) {
    const result = parameters.length
      ? await portable!.query(sql, parameters)
      : (await portable!.exec(sql)).at(-1)!;
    return {
      rows: result.rows,
      rowCount: result.affectedRows,
      command: sql.split(' ')[0],
    };
  },
  on() {},
  removeListener() {},
  release() {},
};
const pool = {
  async connect() {
    return actual ? actual.connect() : client;
  },
  async end() {
    if (actual) {
      await secondary!.end();
      await actual.query('DROP SCHEMA ' + schema + ' CASCADE');
      await actual.end();
    } else await portable!.close();
  },
};
export const db = new Kysely<DatabaseSchema>({
  dialect: nodeCreateDialect({
    pool: pool as unknown as ConstructorParameters<
      typeof PostgresDialect
    >[0]['pool'],
  }),
});
