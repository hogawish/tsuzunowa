import { type Migration, sql } from 'kysely';

export const indexFormulas: Migration = {
  up: async (db) => {
    // A database can have formulas and no rollups.
    await sql`CREATE INDEX nodes_with_calculations_idx ON nodes (root_id)
      WHERE type = 'database' AND jsonb_path_exists(attributes,
        '$.fields.* ? (exists(@.relationFieldId) || exists(@.expression))')`.execute(
      db
    );
    await sql`DROP INDEX nodes_with_rollups_idx`.execute(db);
  },
  down: async (db) => {
    await sql`CREATE INDEX nodes_with_rollups_idx ON nodes (root_id)
      WHERE type = 'database' AND jsonb_path_exists(
        attributes, '$.fields.*.relationFieldId')`.execute(db);
    await sql`DROP INDEX nodes_with_calculations_idx`.execute(db);
  },
};
