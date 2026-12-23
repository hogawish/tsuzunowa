import { sql, type Migration } from 'kysely';

// Normal records use nodes_workspace_parent_idx. Keep the conservative lookup
// of malformed/legacy records without scanning every record for each DB/field.
// Only mismatches have index entries. Building the index still scans nodes and
// may block writes during this transactional migration; no data is rewritten.
export const indexRecordDatabaseMismatches: Migration = {
  async up(db) {
    await sql`create index nodes_workspace_record_database_mismatch_idx
      on nodes(workspace_id, (attributes ->> 'databaseId'))
      where type = 'record'
        and parent_id is distinct from attributes ->> 'databaseId'`.execute(db);
  },
  async down(db) {
    await sql`drop index if exists nodes_workspace_record_database_mismatch_idx`.execute(
      db
    );
  },
};
