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
      .addColumn('membership_version', 'integer', (c) =>
        c.notNull().defaultTo(0)
      )
      .execute();
    await db.schema
      .alterTable('agent_management_keys')
      .addColumn('purpose', 'varchar(16)', (col) =>
        col.notNull().defaultTo('access')
      )
      .addColumn('membership_grant_id', 'uuid')
      .addColumn('membership_version', 'integer', (c) =>
        c.notNull().defaultTo(0)
      )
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
      .addColumn('membership_version', 'integer', (c) => c.notNull())
      .addColumn('private_space_ids', sql`text[]`, (c) =>
        c.notNull().defaultTo(sql`ARRAY[]::text[]`)
      )
      .addColumn('changed_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('changed_at', 'timestamptz', (c) => c.notNull())
      .addPrimaryKeyConstraint('agent_membership_delegations_pk', [
        'account_id',
        'workspace_id',
      ])
      .execute();
    await db.schema
      .createTable('agent_membership_epochs')
      .addColumn('account_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('workspace_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('version', 'integer', (c) => c.notNull())
      .addPrimaryKeyConstraint('agent_membership_epochs_pk', [
        'account_id',
        'workspace_id',
      ])
      .execute();
    // Seed already removed memberships without updating existing user rows/revisions.
    await sql`INSERT INTO agent_membership_epochs(account_id,workspace_id,version) SELECT DISTINCT account_id,workspace_id,1 FROM users WHERE status<>1 OR role='none'`.execute(
      db
    );
    await sql`INSERT INTO agent_membership_epochs(account_id,workspace_id,version)
      SELECT DISTINCT k.account_id,k.workspace_id,1 FROM (SELECT account_id,workspace_id FROM agent_keys UNION SELECT account_id,workspace_id FROM agent_management_keys WHERE workspace_id IS NOT NULL) k
      WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.account_id=k.account_id AND u.workspace_id=k.workspace_id AND u.status=1 AND u.role<>'none')
      ON CONFLICT(account_id,workspace_id) DO NOTHING`.execute(db);
    await sql`CREATE FUNCTION advance_agent_membership_epoch() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        IF TG_OP = 'DELETE' OR (OLD.status=1 AND OLD.role<>'none' AND (NEW.status<>1 OR NEW.role='none')) THEN
          INSERT INTO agent_membership_epochs(account_id,workspace_id,version) VALUES(OLD.account_id,OLD.workspace_id,1)
          ON CONFLICT(account_id,workspace_id) DO UPDATE SET version=agent_membership_epochs.version+1;
        END IF;
        RETURN NULL;
      END; $$`.execute(db);
    await sql`CREATE TRIGGER trg_agent_membership_epoch AFTER UPDATE OF status,role OR DELETE ON users FOR EACH ROW EXECUTE FUNCTION advance_agent_membership_epoch()`.execute(
      db
    );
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
    await sql`UPDATE agent_keys k SET revoked_at=coalesce(k.revoked_at,now()) WHERE EXISTS (SELECT 1 FROM agent_membership_epochs e WHERE e.account_id=k.account_id AND e.workspace_id=k.workspace_id AND e.version<>k.membership_version)`.execute(
      db
    );
    await sql`UPDATE agent_management_keys k SET revoked_at=coalesce(k.revoked_at,now()) WHERE EXISTS (SELECT 1 FROM agent_membership_epochs e WHERE e.account_id=k.account_id AND e.workspace_id=k.workspace_id AND e.version<>k.membership_version)`.execute(
      db
    );
    await sql`DROP TRIGGER trg_agent_membership_epoch ON users`.execute(db);
    await sql`DROP FUNCTION advance_agent_membership_epoch()`.execute(db);
    await db.schema.dropTable('agent_membership_epochs').execute();
    await db.schema.dropTable('agent_membership_delegations').execute();
    await db.schema
      .alterTable('agent_management_keys')
      .dropConstraint('agent_management_key_purpose')
      .execute();
    await db.schema
      .alterTable('agent_management_keys')
      .dropColumn('purpose')
      .dropColumn('membership_grant_id')
      .dropColumn('membership_version')
      .execute();
    await db.schema
      .alterTable('agent_keys')
      .dropColumn('created_workspace_scopes')
      .dropColumn('primary_scope_revoked_at')
      .dropColumn('membership_version')
      .dropColumn('allow_space_creation')
      .dropColumn('allow_workspace_creation')
      .execute();
  },
};
