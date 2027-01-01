import { Migration } from 'kysely';

// Empty until the next account sync fills it in.
export const addWorkspacePageRoles: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('workspaces')
      .addColumn('page_roles', 'text')
      .execute();
  },
  down: async (db) => {
    await db.schema.alterTable('workspaces').dropColumn('page_roles').execute();
  },
};
