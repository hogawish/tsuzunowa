import { sql, type Migration } from 'kysely';

export const addWorkspaceKind: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('workspaces')
      .addColumn('kind', 'varchar(12)', (col) =>
        col.check(sql`kind in ('personal', 'team')`)
      )
      .execute();
    await sql`
      create index workspaces_personal_creator_idx on workspaces (created_by)
      where kind = 'personal'
    `.execute(db);
  },
  down: async (db) => {
    await db.schema.dropIndex('workspaces_personal_creator_idx').execute();
    await db.schema.alterTable('workspaces').dropColumn('kind').execute();
  },
};
