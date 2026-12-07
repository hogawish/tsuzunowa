import { sql, type Migration } from 'kysely';

export const createWorkspaceGroups: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('workspace_groups')
      .addColumn('id', 'varchar(30)', (c) => c.primaryKey())
      .addColumn('workspace_id', 'varchar(30)', (c) =>
        c.notNull().references('workspaces.id').onDelete('cascade')
      )
      .addColumn('name', 'varchar(120)', (c) => c.notNull())
      .addColumn('description', 'text', (c) => c.notNull().defaultTo(''))
      .addColumn('created_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('created_at', 'timestamptz', (c) =>
        c.notNull().defaultTo(sql`now()`)
      )
      .addColumn('updated_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('updated_at', 'timestamptz', (c) =>
        c.notNull().defaultTo(sql`now()`)
      )
      .addUniqueConstraint('workspace_groups_workspace_id_id', [
        'workspace_id',
        'id',
      ])
      .execute();
    await db.schema
      .createTable('workspace_group_members')
      .addColumn('workspace_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('group_id', 'varchar(30)', (c) =>
        c.notNull().references('workspace_groups.id').onDelete('cascade')
      )
      .addColumn('user_id', 'varchar(30)', (c) =>
        c.notNull().references('users.id').onDelete('cascade')
      )
      .addColumn('created_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('created_at', 'timestamptz', (c) =>
        c.notNull().defaultTo(sql`now()`)
      )
      .addPrimaryKeyConstraint('workspace_group_members_pkey', [
        'group_id',
        'user_id',
      ])
      .addForeignKeyConstraint(
        'workspace_group_members_group_workspace',
        ['workspace_id', 'group_id'],
        'workspace_groups',
        ['workspace_id', 'id'],
        (c) => c.onDelete('cascade')
      )
      .execute();
    await db.schema
      .createIndex('workspace_group_members_user_idx')
      .on('workspace_group_members')
      .columns(['workspace_id', 'user_id'])
      .execute();
    await db.schema
      .createTable('workspace_group_grants')
      .addColumn('workspace_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('group_id', 'varchar(30)', (c) =>
        c.notNull().references('workspace_groups.id').onDelete('cascade')
      )
      .addColumn('target_id', 'varchar(30)', (c) =>
        c.notNull().references('nodes.id').onDelete('cascade')
      )
      .addColumn('role', 'varchar(12)', (c) =>
        c.notNull().check(sql`role in ('viewer', 'editor')`)
      )
      .addColumn('created_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('created_at', 'timestamptz', (c) =>
        c.notNull().defaultTo(sql`now()`)
      )
      .addPrimaryKeyConstraint('workspace_group_grants_pkey', [
        'group_id',
        'target_id',
      ])
      .addForeignKeyConstraint(
        'workspace_group_grants_group_workspace',
        ['workspace_id', 'group_id'],
        'workspace_groups',
        ['workspace_id', 'id'],
        (c) => c.onDelete('cascade')
      )
      .execute();
    await db.schema
      .createIndex('workspace_group_grants_target_idx')
      .on('workspace_group_grants')
      .columns(['workspace_id', 'target_id'])
      .execute();
    await db.schema
      .alterTable('collaborations')
      .addColumn('group_role', 'varchar(12)')
      .execute();
  },
  down: async (db) => {
    // Group-derived collaboration projections must not survive rollback.
    await sql`update collaborations as c set
      role = coalesce(n.attributes->'collaborators'->>c.collaborator_id, c.role),
      deleted_at = case when n.attributes->'collaborators'->>c.collaborator_id is null then now() else null end,
      group_role = null
      from nodes as n where n.id = c.node_id and c.group_role is not null`.execute(
      db
    );
    await db.schema
      .alterTable('collaborations')
      .dropColumn('group_role')
      .execute();
    await db.schema.dropTable('workspace_group_grants').execute();
    await db.schema.dropTable('workspace_group_members').execute();
    await db.schema.dropTable('workspace_groups').execute();
  },
};
