import { sql, type Migration } from 'kysely';

export const createBrowseNavigationIndexes: Migration = {
  up: async (db) => {
    // On an existing installation, build concurrently outside this transaction
    // to avoid blocking Workspace writes during startup.
    await sql`
      do $body$
      begin
        if not exists (select 1 from nodes) then
          begin
            lock table nodes in share mode nowait;
            if not exists (select 1 from nodes) then
              create index if not exists nodes_browse_children_idx
                on nodes (workspace_id, parent_id, id)
                where type in ('space', 'page', 'folder', 'database');

              create index if not exists nodes_browse_records_views_idx
                on nodes (workspace_id, parent_id, type, id)
                where type in ('record', 'database_view');
            end if;
          exception when lock_not_available then
            null;
          end;
        end if;
      end $body$
    `.execute(db);
  },
  down: async (db) => {
    await db.schema
      .dropIndex('nodes_browse_records_views_idx')
      .ifExists()
      .execute();
    await db.schema.dropIndex('nodes_browse_children_idx').ifExists().execute();
  },
};
