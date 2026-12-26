import { sql, type Migration } from 'kysely';

/**
 * Why a workspace owner made themselves administrator of a space. The server
 * names the reason for the length of its transaction, like the actor in
 * migration 00063, so the entry and its reason are one row.
 */
export const addAccessHistoryReason: Migration = {
  async up(db) {
    await db.schema
      .alterTable('access_history')
      .addColumn('reason', 'text')
      .execute();
    await sql`
      CREATE FUNCTION access_history_reason() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        NEW.reason := nullif(current_setting('tsuzunowa.reason', true), '');
        RETURN NEW;
      END; $$`.execute(db);
    await sql`
      CREATE TRIGGER trg_access_history_reason
      BEFORE INSERT ON access_history FOR EACH ROW
      WHEN (NEW.kind = 'space_access' AND NEW."after"->>'role' = 'admin')
      EXECUTE FUNCTION access_history_reason()`.execute(db);
  },
  async down(db) {
    await sql`DROP TRIGGER trg_access_history_reason ON access_history`.execute(
      db
    );
    await sql`DROP FUNCTION access_history_reason()`.execute(db);
    await db.schema.alterTable('access_history').dropColumn('reason').execute();
  },
};
