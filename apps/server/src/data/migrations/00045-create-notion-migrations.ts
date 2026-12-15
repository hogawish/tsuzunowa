import { sql, type Migration } from 'kysely';

export const createNotionMigrations: Migration = {
  async up(db) {
    await sql`CREATE TABLE notion_connections (
      id varchar(28) PRIMARY KEY, workspace_id varchar(30) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      name text NOT NULL, secret text NOT NULL, enabled boolean NOT NULL DEFAULT true,
      updated_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
    await sql`CREATE TABLE notion_migration_runs (
      id varchar(28) PRIMARY KEY, workspace_id varchar(30) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      database_id varchar(28) NOT NULL, connection_id varchar(28), actor_id varchar(30) NOT NULL,
      kind text NOT NULL, status text NOT NULL, phase text NOT NULL,
      config jsonb NOT NULL, plan_hash text, error text,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
    await sql`CREATE INDEX notion_runs_database ON notion_migration_runs(workspace_id, database_id, id)`.execute(
      db
    );
    await sql`CREATE TABLE notion_migration_entries (
      run_id varchar(28) NOT NULL REFERENCES notion_migration_runs(id) ON DELETE CASCADE,
      key text NOT NULL, kind text NOT NULL, source_id text, destination_id varchar(28),
      state text NOT NULL, data jsonb NOT NULL, PRIMARY KEY(run_id, key)
    )`.execute(db);
    await sql`CREATE INDEX notion_entries_source ON notion_migration_entries(run_id, kind, source_id)`.execute(
      db
    );
    await sql`CREATE INDEX notion_entries_match ON notion_migration_entries(run_id, kind, (data->>'matchKey'))`.execute(
      db
    );
    await sql`CREATE TABLE notion_migration_tombstones (id varchar(28) PRIMARY KEY, workspace_id varchar(30) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE)`.execute(
      db
    );
  },
  async down(db) {
    await db.schema.dropTable('notion_migration_tombstones').execute();
    await db.schema.dropTable('notion_migration_entries').execute();
    await db.schema.dropTable('notion_migration_runs').execute();
    await db.schema.dropTable('notion_connections').execute();
  },
};
