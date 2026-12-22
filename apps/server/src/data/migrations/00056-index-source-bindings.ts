import { sql, type Migration } from 'kysely';
// Search by source, then check conflicting mappings by destination. Existing
// run-first indexes cannot support either lookup without scanning every run.
export const indexSourceBindings: Migration = {
  async up(db) {
    await sql`create index notion_zip_source_lookup on notion_migration_entries(source_id, destination_id, run_id) where kind='zip-binding' and state='confirmed'`.execute(
      db
    );
    await sql`create index notion_zip_destination_lookup on notion_migration_entries(destination_id, source_id, run_id) where kind='zip-binding' and state='confirmed'`.execute(
      db
    );
  },
  async down(db) {
    await sql`drop index if exists notion_zip_source_lookup`.execute(db);
    await sql`drop index if exists notion_zip_destination_lookup`.execute(db);
  },
};
