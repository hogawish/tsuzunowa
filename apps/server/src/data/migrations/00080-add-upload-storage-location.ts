import type { Migration } from 'kysely';

/**
 * Where the bytes of an uploaded file are kept.
 *
 * `primary` is the storage of the server configuration, and an empty
 * `object_key` means `path`, so files stored before this need no change. The
 * other columns stay empty for a file that is stored as it was sent.
 */
export const addUploadStorageLocation: Migration = {
  async up(db) {
    await db.schema
      .alterTable('uploads')
      .addColumn('storage_id', 'text', (column) =>
        column.notNull().defaultTo('primary')
      )
      .addColumn('object_key', 'text')
      .addColumn('encryption_format', 'text')
      .addColumn('encryption_key_id', 'text')
      .addColumn('encrypted_file_key', 'bytea')
      .addColumn('stored_size', 'bigint')
      .execute();
  },
  async down(db) {
    await db.schema
      .alterTable('uploads')
      .dropColumn('stored_size')
      .dropColumn('encrypted_file_key')
      .dropColumn('encryption_key_id')
      .dropColumn('encryption_format')
      .dropColumn('object_key')
      .dropColumn('storage_id')
      .execute();
  },
};
