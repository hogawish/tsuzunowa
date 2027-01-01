import { sql, type Migration } from 'kysely';

const tables = ['page_shares', 'workspace_group_grants'] as const;

// The recorders of migration 00063 for these two tables. They now also tell
// that a share reaches everything below its page, and only when it does, so
// that earlier entries keep their meaning.
const recorders = (withEverything: boolean) => {
  const state = (row: 'OLD' | 'NEW') =>
    `jsonb_build_object('role', ${row}.role,
          'includesFolders', ${row}.include_folder_descendants)${
            withEverything
              ? ` || CASE WHEN ${row}.include_everything
            THEN '{"includesEverything": true}'::jsonb ELSE '{}'::jsonb END`
              : ''
          }`;
  const recorder = (table: string, declare: string, record: string) =>
    `CREATE OR REPLACE FUNCTION record_access_${table}() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE
      v_before jsonb;
      v_after jsonb;${declare}
    BEGIN
      IF TG_OP <> 'INSERT' THEN
        v_before := ${state('OLD')};
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := ${state('NEW')};
      ELSE
        NEW := OLD;
      END IF;
      ${record}
      RETURN NULL;
    END; $$`;
  return [
    recorder(
      'page_shares',
      `
      v_workspace text;`,
      `v_workspace := coalesce(
        (SELECT workspace_id FROM nodes WHERE id = NEW.page_id),
        (SELECT workspace_id FROM users WHERE id = NEW.viewer_id));
      PERFORM access_history_add('page_share', v_workspace,
        'user', NEW.viewer_id, NULL, 'page', NEW.page_id, v_before, v_after);`
    ),
    recorder(
      'workspace_group_grants',
      '',
      `PERFORM access_history_add('group_access', NEW.workspace_id,
        'group', NEW.group_id, NULL,
        CASE right(NEW.target_id, 2) WHEN 'sp' THEN 'space' ELSE 'page' END,
        NEW.target_id, v_before, v_after);`
    ),
  ];
};

/**
 * A page share that reaches everything below its page: folders, databases and
 * rows, whatever lies between. Every share made before this keeps its reach.
 */
export const addShareEverything: Migration = {
  async up(db) {
    for (const table of tables)
      await db.schema
        .alterTable(table)
        .addColumn('include_everything', 'boolean', (column) =>
          column.notNull().defaultTo(false)
        )
        .execute();
    for (const statement of recorders(true))
      await sql.raw(statement).execute(db);
  },
  async down(db) {
    for (const statement of recorders(false))
      await sql.raw(statement).execute(db);
    for (const table of tables)
      await db.schema
        .alterTable(table)
        .dropColumn('include_everything')
        .execute();
  },
};
