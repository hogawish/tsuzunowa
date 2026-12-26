import { sql, type Migration } from 'kysely';

/**
 * Moves finished uploads to an external storage in the background.
 *
 * Everything starts out empty and switched off. Rows of `storage_deletions`
 * outlive the upload they came from, so they refer to nothing.
 */
export const createStorageTransfers: Migration = {
  async up(db) {
    await sql`CREATE TABLE storage_settings (
      id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      enabled boolean NOT NULL DEFAULT false,
      -- Files finished before this stay where they are.
      enabled_at timestamptz,
      rules jsonb NOT NULL DEFAULT '[]',
      version integer NOT NULL DEFAULT 0,
      updated_by varchar(30),
      updated_at timestamptz,
      CHECK (NOT enabled OR enabled_at IS NOT NULL)
    )`.execute(db);
    await sql`INSERT INTO storage_settings DEFAULT VALUES`.execute(db);

    await sql`CREATE TABLE storage_links (
      storage_id text PRIMARY KEY,
      link_id text NOT NULL,
      number bigint NOT NULL,
      token text NOT NULL,
      -- Hash of the secret that the server which may write keeps on its disk.
      writer text NOT NULL,
      -- Set while the number is being raised.
      next_token text,
      -- Why this server may only read from the storage. Null if it may write.
      stop_reason text,
      stopped_at timestamptz,
      checked_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);

    await sql`CREATE TABLE storage_transfers (
      id uuid PRIMARY KEY,
      file_id varchar(30) NOT NULL,
      upload_id varchar(30) NOT NULL,
      version_id varchar(30) NOT NULL,
      workspace_id varchar(30) NOT NULL,
      from_storage_id text NOT NULL,
      to_storage_id text NOT NULL,
      object_key text NOT NULL,
      status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'copied', 'done', 'cancelled', 'failed')),
      size bigint NOT NULL,
      sha256 text,
      attempts integer NOT NULL DEFAULT 0,
      next_at timestamptz NOT NULL DEFAULT now(),
      lease_id text,
      lease_until timestamptz,
      last_error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz
    )`.execute(db);
    await sql`CREATE INDEX storage_transfers_open_idx
      ON storage_transfers (next_at)
      WHERE status IN ('pending', 'copied')`.execute(db);
    await sql`CREATE INDEX storage_transfers_file_idx
      ON storage_transfers (file_id)`.execute(db);

    await sql`CREATE TABLE storage_deletions (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      storage_id text NOT NULL,
      object_key text NOT NULL,
      file_id varchar(30) NOT NULL,
      version_id varchar(30) NOT NULL,
      workspace_id varchar(30) NOT NULL,
      reason text NOT NULL
        CHECK (reason IN ('moved', 'file_deleted', 'move_cancelled')),
      delete_after timestamptz NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      next_at timestamptz NOT NULL DEFAULT now(),
      last_error text,
      created_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz,
      UNIQUE (storage_id, object_key)
    )`.execute(db);
    await sql`CREATE INDEX storage_deletions_open_idx
      ON storage_deletions (delete_after)
      WHERE deleted_at IS NULL`.execute(db);
    await sql`CREATE INDEX storage_deletions_file_idx
      ON storage_deletions (file_id)
      WHERE deleted_at IS NULL`.execute(db);

    // Whether the rules have been applied to a finished upload.
    await sql`ALTER TABLE uploads
      ADD COLUMN storage_decided_at timestamptz`.execute(db);
    await sql`CREATE INDEX uploads_storage_undecided_idx
      ON uploads (uploaded_at)
      WHERE storage_decided_at IS NULL AND uploaded_at IS NOT NULL`.execute(db);
  },
  async down(db) {
    await sql`DROP INDEX uploads_storage_undecided_idx`.execute(db);
    await sql`ALTER TABLE uploads DROP COLUMN storage_decided_at`.execute(db);
    for (const table of [
      'storage_deletions',
      'storage_transfers',
      'storage_links',
      'storage_settings',
    ])
      await db.schema.dropTable(table).execute();
  },
};
