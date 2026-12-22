import { type Migration, sql } from 'kysely';

export const createServerAppearance: Migration = {
  up: async (db) => {
    await sql`CREATE TABLE server_appearance (
      id integer PRIMARY KEY CHECK (id = 1),
      theme text NOT NULL CHECK (theme IN ('classic', 'tsuzunowa')),
      version integer NOT NULL CHECK (version >= 0)
    )`.execute(db);
    await sql`INSERT INTO server_appearance VALUES (1, 'classic', 0)`.execute(
      db
    );
  },
  down: async (db) => {
    await db.schema.dropTable('server_appearance').execute();
  },
};
