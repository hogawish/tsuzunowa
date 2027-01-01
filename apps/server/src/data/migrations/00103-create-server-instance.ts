import { type Migration, sql } from 'kysely';

/**
 * Tells this server from any other one that answers at the same address. It is
 * made once and stays with the database, so a restored backup is still the same
 * server. It is random, and says nothing about who runs it.
 */
export const createServerInstance: Migration = {
  up: async (db) => {
    await sql`CREATE TABLE server_instance (
      id integer PRIMARY KEY CHECK (id = 1),
      instance_id text NOT NULL
    )`.execute(db);
    await sql`INSERT INTO server_instance
      VALUES (1, gen_random_uuid()::text)`.execute(db);
  },
  down: async (db) => {
    await db.schema.dropTable('server_instance').execute();
  },
};
