import { sql, type Migration } from 'kysely';

/** What was found when a storage was compared with the database. */
export const createStorageChecks: Migration = {
  async up(db) {
    await sql`CREATE TABLE storage_checks (
      storage_id text PRIMARY KEY,
      -- What is running, if it was seen alive lately. Null once it is over.
      task text CHECK (task IN ('check', 'repair')),
      run_id uuid NOT NULL,
      alive_at timestamptz NOT NULL,
      objects integer NOT NULL DEFAULT 0,
      started_at timestamptz NOT NULL,
      -- Set when everything below is known.
      finished_at timestamptz,
      last_error text,
      link_id text,
      number bigint,
      started text,
      -- Whether the storage was changed by another server in the meantime.
      other_server boolean NOT NULL DEFAULT false,
      -- Whether nothing in the storage is from a workspace of this server.
      foreign_files boolean NOT NULL DEFAULT false,
      report jsonb
    )`.execute(db);
    await sql`CREATE TABLE storage_check_files (
      storage_id text NOT NULL,
      file_id varchar(30) NOT NULL,
      kind text NOT NULL CHECK (kind IN ('lost', 'found')),
      object_key text NOT NULL,
      PRIMARY KEY (storage_id, file_id)
    )`.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('storage_check_files').execute();
    await db.schema.dropTable('storage_checks').execute();
  },
};
