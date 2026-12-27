import { type Migration, sql } from 'kysely';

export const createServerNotice: Migration = {
  up: async (db) => {
    await sql`CREATE TABLE server_notice (
      id integer PRIMARY KEY CHECK (id = 1),
      message text NOT NULL,
      tone text NOT NULL CHECK (tone IN ('info', 'warning')),
      version integer NOT NULL CHECK (version >= 0)
    )`.execute(db);
    await sql`INSERT INTO server_notice VALUES (1, '', 'info', 0)`.execute(db);
  },
  down: async (db) => {
    await db.schema.dropTable('server_notice').execute();
  },
};
