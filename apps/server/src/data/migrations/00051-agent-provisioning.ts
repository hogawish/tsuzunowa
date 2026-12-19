import { sql, type Migration } from 'kysely';

export const agentProvisioning: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('agent_keys')
      .addColumn('allow_workspace_creation', 'boolean', (col) =>
        col.notNull().defaultTo(false)
      )
      .addColumn('allow_space_creation', 'boolean', (col) =>
        col.notNull().defaultTo(false)
      )
      .addColumn('created_workspace_scopes', 'jsonb', (col) =>
        col.notNull().defaultTo(sql`'{}'::jsonb`)
      )
      .addColumn('primary_scope_revoked_at', 'timestamptz')
      .execute();
    await db.schema
      .alterTable('agent_management_keys')
      .addColumn('purpose', 'varchar(16)', (col) =>
        col.notNull().defaultTo('access')
      )
      .addColumn('membership_grant_id', 'uuid')
      .execute();
    await sql`ALTER TABLE agent_management_keys ADD CONSTRAINT agent_management_key_purpose CHECK ((purpose='access' AND membership_grant_id IS NULL) OR (purpose='membership' AND workspace_id IS NOT NULL AND membership_grant_id IS NOT NULL))`.execute(
      db
    );
    await db.schema
      .createTable('agent_membership_delegations')
      .addColumn('account_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('workspace_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('enabled', 'boolean', (c) => c.notNull())
      .addColumn('grant_id', 'uuid', (c) => c.notNull())
      .addColumn('changed_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('changed_at', 'timestamptz', (c) => c.notNull())
      .addPrimaryKeyConstraint('agent_membership_delegations_pk', [
        'account_id',
        'workspace_id',
      ])
      .execute();
  },
  down: async (db) => {
    // Older servers interpret all management credentials as access managers.
    // Retire membership-only keys before dropping their purpose marker.
    await sql`UPDATE agent_management_keys SET revoked_at = coalesce(revoked_at, now()) WHERE purpose = 'membership'`.execute(
      db
    );
    // Old schemas cannot represent a revoked initial grant on a live multi-Workspace key.
    await sql`UPDATE agent_keys SET revoked_at = coalesce(revoked_at, now()) WHERE primary_scope_revoked_at IS NOT NULL`.execute(
      db
    );
    await db.schema.dropTable('agent_membership_delegations').execute();
    await db.schema
      .alterTable('agent_management_keys')
      .dropConstraint('agent_management_key_purpose')
      .execute();
    await db.schema
      .alterTable('agent_management_keys')
      .dropColumn('purpose')
      .dropColumn('membership_grant_id')
      .execute();
    await db.schema
      .alterTable('agent_keys')
      .dropColumn('created_workspace_scopes')
      .dropColumn('primary_scope_revoked_at')
      .dropColumn('allow_space_creation')
      .dropColumn('allow_workspace_creation')
      .execute();
  },
};
