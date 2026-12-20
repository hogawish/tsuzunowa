import { PGlite } from '@electric-sql/pglite';
import { Kysely, type PostgresDialect } from 'kysely';

import type { DatabaseSchema } from '@colanode/server/data/schema';
import { nodeCreateDialect } from '@colanode/server/lib/node-create-timing';

export const pg = new PGlite();
const client = {
  async query(sql: string, parameters: unknown[] = []) {
    const result = parameters.length
      ? await pg.query(sql, parameters)
      : (await pg.exec(sql)).at(-1)!;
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
    return client;
  },
  async end() {
    await pg.close();
  },
};
export const db = new Kysely<DatabaseSchema>({
  dialect: nodeCreateDialect({
    pool: pool as unknown as ConstructorParameters<
      typeof PostgresDialect
    >[0]['pool'],
  }),
});
