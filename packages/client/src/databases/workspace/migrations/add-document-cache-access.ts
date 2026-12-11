import { type Migration, sql } from 'kysely';

export const addDocumentCacheAccess: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('documents')
      .addColumn('last_opened_at', 'text')
      .execute();
    await db.schema
      .createTable('record_activity')
      .addColumn('id', 'text', (col) => col.primaryKey())
      .addColumn('revision', 'integer', (col) => col.notNull())
      .addColumn('updated_at', 'text', (col) => col.notNull())
      .addColumn('updated_by', 'text', (col) => col.notNull())
      .execute();
    await sql`
      insert into record_activity (id, revision, updated_at, updated_by)
        select d.id, d.server_revision, coalesce(d.updated_at, d.created_at), coalesce(d.updated_by, d.created_by)
        from documents d join nodes n on n.id = d.id where n.type = 'record'
    `.execute(db);
  },
  down: async (db) => {
    await db.schema.dropTable('record_activity').execute();
    await db.schema
      .alterTable('documents')
      .dropColumn('last_opened_at')
      .execute();
  },
};
