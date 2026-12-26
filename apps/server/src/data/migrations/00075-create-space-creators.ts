import { sql, type Migration } from 'kysely';

// The recorder of migration 00063 for workspace settings, which now also
// tells whether chosen people may create spaces.
const recordWorkspaces = (withSelected: boolean) => {
  const state = (row: 'OLD' | 'NEW') =>
    `jsonb_build_object('active', ${row}.status = 1,
          'agentAccess', ${row}.agent_access_enabled,
          'spaceCreationAdminsOnly', ${row}.space_creation_admins_only${
            withSelected
              ? `,
          'spaceCreationSelected', ${row}.space_creation_selected`
              : ''
          })`;
  return [
    `CREATE OR REPLACE FUNCTION record_access_workspaces() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
    DECLARE
      v_before jsonb;
      v_after jsonb;
    BEGIN
      IF TG_OP <> 'INSERT' THEN
        v_before := ${state('OLD')};
      END IF;
      IF TG_OP <> 'DELETE' THEN
        v_after := ${state('NEW')};
      ELSE
        NEW := OLD;
      END IF;
      PERFORM access_history_add('workspace_policy', NEW.id,
        NULL, NULL, NULL, 'workspace', NEW.id, v_before, v_after);
      RETURN NULL;
    END; $$`,
    `DROP TRIGGER trg_record_access_workspaces_1 ON workspaces`,
    `CREATE TRIGGER trg_record_access_workspaces_1
      AFTER UPDATE OF status, agent_access_enabled, space_creation_admins_only${
        withSelected ? ', space_creation_selected' : ''
      }
      ON workspaces FOR EACH ROW EXECUTE FUNCTION record_access_workspaces()`,
  ];
};

/**
 * People who may create spaces although creation is limited to administrators.
 *
 * `space_creation_selected` only has a meaning together with
 * `space_creation_admins_only`. A server that does not know it therefore
 * allows administrators alone.
 */
export const createSpaceCreators: Migration = {
  async up(db) {
    await db.schema
      .alterTable('workspaces')
      .addColumn('space_creation_selected', 'boolean', (column) =>
        column.notNull().defaultTo(false)
      )
      .execute();
    await db.schema
      .createTable('workspace_space_creators')
      .addColumn('user_id', 'varchar(30)', (column) =>
        column.primaryKey().references('users.id').onDelete('cascade')
      )
      .addColumn('workspace_id', 'varchar(30)', (column) =>
        column.notNull().references('workspaces.id').onDelete('cascade')
      )
      .addColumn('added_by', 'varchar(30)', (column) => column.notNull())
      .addColumn('added_at', 'timestamptz', (column) =>
        column.notNull().defaultTo(sql`now()`)
      )
      .execute();
    await db.schema
      .createIndex('workspace_space_creators_workspace_idx')
      .on('workspace_space_creators')
      .column('workspace_id')
      .execute();

    for (const statement of [
      ...recordWorkspaces(true),
      `CREATE FUNCTION record_access_workspace_space_creators() RETURNS trigger
        LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      DECLARE
        v_allowed jsonb := '{"allowSpaceCreation": true}';
      BEGIN
        IF TG_OP = 'INSERT' THEN
          PERFORM access_history_add('space_creation', NEW.workspace_id,
            'user', NEW.user_id, NULL, 'workspace', NEW.workspace_id,
            NULL, v_allowed);
        ELSE
          PERFORM access_history_add('space_creation', OLD.workspace_id,
            'user', OLD.user_id, NULL, 'workspace', OLD.workspace_id,
            v_allowed, NULL);
        END IF;
        RETURN NULL;
      END; $$`,
      `CREATE TRIGGER trg_record_access_workspace_space_creators_0
        AFTER INSERT OR DELETE ON workspace_space_creators FOR EACH ROW
        EXECUTE FUNCTION record_access_workspace_space_creators()`,
      // Roles change in many places. Whoever stops being a collaborator loses
      // the permission for good, so that it cannot come back unnoticed.
      `CREATE FUNCTION end_space_creator() RETURNS trigger
        LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        DELETE FROM workspace_space_creators WHERE user_id = NEW.id;
        RETURN NULL;
      END; $$`,
      `CREATE TRIGGER trg_end_space_creator
        AFTER UPDATE OF role, status ON users FOR EACH ROW
        WHEN (NEW.role <> 'collaborator' OR NEW.status <> 1)
        EXECUTE FUNCTION end_space_creator()`,
    ])
      await sql.raw(statement).execute(db);
  },
  async down(db) {
    for (const statement of [
      'DROP TRIGGER trg_end_space_creator ON users',
      'DROP FUNCTION end_space_creator()',
      'DROP TABLE workspace_space_creators',
      'DROP FUNCTION record_access_workspace_space_creators()',
      ...recordWorkspaces(false),
      'ALTER TABLE workspaces DROP COLUMN space_creation_selected',
    ])
      await sql.raw(statement).execute(db);
  },
};
