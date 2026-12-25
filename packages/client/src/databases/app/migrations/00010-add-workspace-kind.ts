import { Migration } from 'kysely';

// Empty until the next account sync fills it in.
export const addWorkspaceKind: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('workspaces')
      .addColumn('kind', 'text')
      .execute();
  },
  down: async (db) => {
    await db.schema.alterTable('workspaces').dropColumn('kind').execute();
  },
};
