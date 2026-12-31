import { sql, type Migration } from 'kysely';

/**
 * Who may download attachments, for spaces where not everyone may.
 *
 * A space without a row has no limit, so nothing changes for existing ones.
 */
export const createSpaceDownloadLimits: Migration = {
  async up(db) {
    await db.schema
      .createTable('space_download_limits')
      .addColumn('space_id', 'varchar(30)', (column) =>
        column.primaryKey().references('nodes.id').onDelete('cascade')
      )
      .addColumn('workspace_id', 'varchar(30)', (column) =>
        column.notNull().references('workspaces.id').onDelete('cascade')
      )
      .addColumn('downloads', 'text', (column) =>
        column.notNull().check(sql`downloads IN ('editors', 'admins')`)
      )
      .addColumn('updated_by', 'varchar(30)', (column) => column.notNull())
      .addColumn('updated_at', 'timestamptz', (column) =>
        column.notNull().defaultTo(sql`now()`)
      )
      .execute();
    await db.schema
      .createIndex('space_download_limits_workspace_idx')
      .on('space_download_limits')
      .column('workspace_id')
      .execute();

    for (const statement of [
      // A limit also ends when its space is deleted. That is not a change to
      // "everyone", and the deletion of the space is recorded by itself.
      `CREATE FUNCTION record_access_space_download_limits() RETURNS trigger
        LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      DECLARE
        v_before jsonb := '{"downloads": "everyone"}';
        v_after jsonb := '{"downloads": "everyone"}';
      BEGIN
        IF TG_OP <> 'INSERT' THEN
          v_before := jsonb_build_object('downloads', OLD.downloads);
        END IF;
        IF TG_OP <> 'DELETE' THEN
          v_after := jsonb_build_object('downloads', NEW.downloads);
        ELSE
          NEW := OLD;
          IF NOT EXISTS (SELECT 1 FROM nodes WHERE id = OLD.space_id) THEN
            RETURN NULL;
          END IF;
        END IF;
        PERFORM access_history_add('download_limit', NEW.workspace_id,
          NULL, NULL, NULL, 'space', NEW.space_id, v_before, v_after);
        RETURN NULL;
      END; $$`,
      `CREATE TRIGGER trg_record_access_space_download_limits_0
        AFTER INSERT OR UPDATE OR DELETE ON space_download_limits FOR EACH ROW
        EXECUTE FUNCTION record_access_space_download_limits()`,
    ])
      await sql.raw(statement).execute(db);
  },
  async down(db) {
    await db.schema.dropTable('space_download_limits').execute();
    await sql
      .raw('DROP FUNCTION record_access_space_download_limits()')
      .execute(db);
  },
};
