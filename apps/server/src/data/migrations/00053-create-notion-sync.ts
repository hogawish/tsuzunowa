import { sql, type Migration } from 'kysely';

export const createNotionSync: Migration = {
  async up(db) {
    await db.schema
      .alterTable('notion_migration_runs')
      .addColumn('execution', 'integer', (c) => c.notNull().defaultTo(0))
      .execute();
    await sql`CREATE TABLE notion_connection_identities (
      connection_id varchar(28) PRIMARY KEY REFERENCES notion_connections(id) ON DELETE CASCADE,
      secret_version text NOT NULL, credential_key text, bot_id text, external_workspace_id text
    )`.execute(db);
    await sql`CREATE TABLE notion_read_budgets (
      id text PRIMARY KEY, next_at timestamptz NOT NULL DEFAULT now(),
      blocked boolean NOT NULL DEFAULT false, version integer NOT NULL DEFAULT 1,
      probe_id text, probe_until timestamptz
    )`.execute(db);
    await sql`CREATE TABLE notion_sync_settings (
      workspace_id varchar(30) PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      enabled boolean NOT NULL DEFAULT true,
      interval_seconds integer NOT NULL DEFAULT 300 CHECK(interval_seconds BETWEEN 60 AND 86400)
    )`.execute(db);
    await sql`CREATE TABLE notion_sync_targets (
      database_id varchar(28) PRIMARY KEY, workspace_id varchar(30) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      connection_id varchar(28) NOT NULL, actor_id varchar(30) NOT NULL,
      approved_by varchar(30) NOT NULL, approved_at timestamptz NOT NULL DEFAULT now(),
      secret_version text NOT NULL, external_identity text NOT NULL,
      grant_revoked boolean NOT NULL DEFAULT false,
      source_database_id text NOT NULL, data_source_id text NOT NULL,
      parent_id varchar(28) NOT NULL, config jsonb NOT NULL,
      policy text NOT NULL DEFAULT 'off' CHECK(policy IN ('inherit', 'on', 'off')),
      version integer NOT NULL DEFAULT 1, baseline_complete boolean NOT NULL DEFAULT false,
      cursor text, active_run_id varchar(28), next_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
    await sql`CREATE INDEX notion_sync_due ON notion_sync_targets(next_at, database_id) WHERE policy <> 'off'`.execute(
      db
    );
    await sql`CREATE INDEX notion_sync_workspace ON notion_sync_targets(workspace_id, database_id)`.execute(
      db
    );
    await sql`CREATE TABLE notion_sync_rows (
      database_id varchar(28) NOT NULL REFERENCES notion_sync_targets(database_id) ON DELETE CASCADE,
      source_id text NOT NULL, destination_id varchar(28) NOT NULL, data jsonb,
      PRIMARY KEY(database_id, source_id), UNIQUE(database_id, destination_id)
    )`.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('notion_sync_rows').execute();
    await db.schema.dropTable('notion_sync_targets').execute();
    await db.schema.dropTable('notion_sync_settings').execute();
    await db.schema.dropTable('notion_connection_identities').execute();
    await db.schema.dropTable('notion_read_budgets').execute();
    await db.schema
      .alterTable('notion_migration_runs')
      .dropColumn('execution')
      .execute();
  },
};
