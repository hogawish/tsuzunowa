import { type Migration, sql } from 'kysely';

export const createServerBrowserStorage: Migration = {
  up: async (db) => {
    await sql`CREATE TABLE server_browser_storage (
      id integer PRIMARY KEY CHECK (id = 1),
      policy jsonb NOT NULL,
      version integer NOT NULL CHECK (version >= 0)
    )`.execute(db);
    // Every amount unset: browsers keep what they kept before.
    await sql`INSERT INTO server_browser_storage VALUES (1, '{
      "text": { "default": null, "max": null },
      "files": { "default": null, "max": null, "keep": true, "days": null }
    }', 0)`.execute(db);
  },
  down: async (db) => {
    await db.schema.dropTable('server_browser_storage').execute();
  },
};
