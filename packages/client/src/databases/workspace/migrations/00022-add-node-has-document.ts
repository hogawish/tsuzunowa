import type { Kysely, Migration } from 'kysely';

export const addNodeHasDocument: Migration = {
  up: async (db: Kysely<unknown>) => {
    await db.schema
      .alterTable('nodes')
      .addColumn('has_document', 'integer')
      .execute();
  },
  down: async (db: Kysely<unknown>) => {
    await db.schema.alterTable('nodes').dropColumn('has_document').execute();
  },
};
