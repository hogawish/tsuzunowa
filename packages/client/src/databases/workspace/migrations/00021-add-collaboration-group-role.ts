import type { Migration } from 'kysely';

export const addCollaborationGroupRole: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('collaborations')
      .addColumn('group_role', 'text')
      .execute();
  },
  down: async (db) => {
    await db.schema
      .alterTable('collaborations')
      .dropColumn('group_role')
      .execute();
  },
};
