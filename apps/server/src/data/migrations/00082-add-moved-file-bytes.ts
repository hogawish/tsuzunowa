import type { Migration } from 'kysely';

/**
 * The part of `file_bytes` that is in an external storage. Nothing was before
 * this, so zero is right for the samples there are.
 */
export const addMovedFileBytes: Migration = {
  async up(db) {
    await db.schema
      .alterTable('usage_capacity')
      .addColumn('moved_file_bytes', 'bigint', (column) =>
        column.notNull().defaultTo(0)
      )
      .execute();
  },
  async down(db) {
    await db.schema
      .alterTable('usage_capacity')
      .dropColumn('moved_file_bytes')
      .execute();
  },
};
