import type { Migration } from 'kysely';

export const addWorkspaceSpaceCreationPolicy: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('workspaces')
      .addColumn('space_creation_admins_only', 'boolean', (column) =>
        column.notNull().defaultTo(false)
      )
      .execute();
  },
  down: async (db) => {
    await db.schema
      .alterTable('workspaces')
      .dropColumn('space_creation_admins_only')
      .execute();
  },
};
