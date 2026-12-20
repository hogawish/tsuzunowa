import { randomUUID } from 'node:crypto';

import { Kysely, PostgresDialect } from 'kysely';
import postgres from 'pg';

import type { DatabaseSchema } from '@colanode/server/data/schema';

import { db as portable } from './notion-database';

const url = process.env.NOTION_RATE_TEST_POSTGRES_URL;
// Opt-in local concurrency acceptance uses only the dedicated synthetic service.
if (
  url &&
  url !== 'postgres://synthetic:synthetic-only@127.0.0.1:19492/notion_sync'
)
  throw Error('Unexpected synthetic PostgreSQL endpoint');
const schema = 'notion_rate_' + randomUUID().replaceAll('-', '');
const pool = url
  ? new postgres.Pool({
      connectionString: url,
      options: '-c search_path=' + schema,
    })
  : null;
if (pool) await pool.query('CREATE SCHEMA ' + schema);
export const concurrent = !!pool;
export const db = pool
  ? new Kysely<DatabaseSchema>({ dialect: new PostgresDialect({ pool }) })
  : portable;
export async function close() {
  if (pool) {
    await pool.query('DROP SCHEMA ' + schema + ' CASCADE');
    await db.destroy();
    await portable.destroy();
  } else await db.destroy();
}
