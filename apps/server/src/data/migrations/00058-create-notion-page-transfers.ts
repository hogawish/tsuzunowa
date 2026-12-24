import { sql, type Migration } from 'kysely';

export const createNotionPageTransfers: Migration = {
  async up(db) {
    await sql`CREATE TABLE notion_page_links (
      id varchar(28) PRIMARY KEY, workspace_id varchar(30) NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      page_id varchar(28) NOT NULL, actor_id varchar(30) NOT NULL,
      connection_id varchar(28) NOT NULL, secret_version text NOT NULL,
      source_id text NOT NULL, source_workspace text NOT NULL, version integer NOT NULL DEFAULT 1,
      baseline jsonb, UNIQUE(workspace_id,page_id)
    )`.execute(db);
    await sql`CREATE TABLE notion_page_reviews (
      id varchar(28) PRIMARY KEY, link_id varchar(28) NOT NULL REFERENCES notion_page_links(id) ON DELETE CASCADE,
      actor_id varchar(30) NOT NULL, kind text NOT NULL, data jsonb NOT NULL, expires_at timestamptz NOT NULL
    )`.execute(db);
    await sql`CREATE TABLE notion_page_approvals (
      id varchar(28) PRIMARY KEY, link_id varchar(28) NOT NULL REFERENCES notion_page_links(id) ON DELETE CASCADE,
      actor_id varchar(30) NOT NULL, version integer NOT NULL, secret text,
      identity jsonb NOT NULL, account jsonb NOT NULL, expires_at timestamptz NOT NULL
    )`.execute(db);
    await sql`CREATE INDEX notion_page_review_expiry ON notion_page_reviews(expires_at)`.execute(
      db
    );
    await sql`CREATE INDEX notion_page_review_scope ON notion_page_reviews(link_id,actor_id,expires_at DESC,id DESC)`.execute(
      db
    );
    await sql`CREATE INDEX notion_page_approval_expiry ON notion_page_approvals(expires_at) WHERE secret IS NOT NULL`.execute(
      db
    );
    await sql`CREATE TABLE notion_page_operations (
      id varchar(28) PRIMARY KEY, link_id varchar(28) NOT NULL REFERENCES notion_page_links(id) ON DELETE CASCADE,
      actor_id varchar(30) NOT NULL, preview_id varchar(28) NOT NULL UNIQUE,
      status text NOT NULL, data jsonb NOT NULL, generation integer NOT NULL DEFAULT 0,
      lease_until timestamptz, next_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
    await sql`CREATE UNIQUE INDEX notion_page_one_active ON notion_page_operations(link_id) WHERE status IN ('ready','running','waiting','uncertain','partially-applied')`.execute(
      db
    );
    await sql`CREATE INDEX notion_page_due ON notion_page_operations(next_at) WHERE status IN ('ready','waiting','running')`.execute(
      db
    );
    await sql`CREATE TABLE notion_page_source_leases (
      source_id text PRIMARY KEY, operation_id varchar(28) NOT NULL REFERENCES notion_page_operations(id) ON DELETE CASCADE,
      generation integer NOT NULL, expires_at timestamptz NOT NULL
    )`.execute(db);
  },
  async down(db) {
    for (const table of [
      'notion_page_source_leases',
      'notion_page_operations',
      'notion_page_approvals',
      'notion_page_reviews',
      'notion_page_links',
    ])
      await db.schema.dropTable(table).execute();
  },
};
