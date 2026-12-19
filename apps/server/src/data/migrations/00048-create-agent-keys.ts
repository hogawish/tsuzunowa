import type { Migration } from 'kysely';

export const createAgentKeys: Migration = {
  up: async (db) => {
    await db.schema
      .alterTable('workspaces')
      .addColumn('agent_access_enabled', 'boolean', (col) =>
        col.notNull().defaultTo(true)
      )
      .execute();
    await db.schema
      .createTable('agent_keys')
      .addColumn('id', 'uuid', (col) => col.primaryKey())
      .addColumn('account_id', 'varchar(30)', (col) =>
        col.notNull().references('accounts.id').onDelete('cascade')
      )
      .addColumn('workspace_id', 'varchar(30)', (col) =>
        col.notNull().references('workspaces.id').onDelete('cascade')
      )
      .addColumn('name', 'varchar(120)', (col) => col.notNull())
      .addColumn('secret_hash', 'varchar(64)')
      .addColumn('claimed_at', 'timestamptz')
      .addColumn('scopes', 'jsonb', (col) => col.notNull())
      .addColumn('created_at', 'timestamptz', (col) => col.notNull())
      .addColumn('expires_at', 'timestamptz', (col) => col.notNull())
      .addColumn('revoked_at', 'timestamptz')
      .addColumn('last_used_at', 'timestamptz')
      .execute();
    await db.schema
      .createIndex('agent_keys_account_idx')
      .on('agent_keys')
      .column('account_id')
      .execute();
    await db.schema
      .createIndex('agent_keys_workspace_idx')
      .on('agent_keys')
      .column('workspace_id')
      .execute();
    await db.schema
      .createTable('agent_management_keys')
      .addColumn('id', 'uuid', (col) => col.primaryKey())
      .addColumn('account_id', 'varchar(30)', (col) =>
        col.notNull().references('accounts.id').onDelete('cascade')
      )
      .addColumn('workspace_id', 'varchar(30)', (col) =>
        col.references('workspaces.id').onDelete('cascade')
      )
      .addColumn('name', 'varchar(120)', (col) => col.notNull())
      .addColumn('secret_hash', 'varchar(64)', (col) => col.notNull())
      .addColumn('created_at', 'timestamptz', (col) => col.notNull())
      .addColumn('expires_at', 'timestamptz', (col) => col.notNull())
      .addColumn('revoked_at', 'timestamptz')
      .addColumn('last_used_at', 'timestamptz')
      .execute();
    await db.schema
      .createTable('agent_key_events')
      .addColumn('id', 'uuid', (col) => col.primaryKey())
      .addColumn('key_id', 'uuid', (col) => col.notNull())
      .addColumn('workspace_id', 'varchar(30)')
      .addColumn('actor_account_id', 'varchar(30)', (col) => col.notNull())
      .addColumn('action', 'varchar(24)', (col) => col.notNull())
      .addColumn('created_at', 'timestamptz', (col) => col.notNull())
      .execute();
    await db.schema
      .createIndex('agent_key_events_key_idx')
      .on('agent_key_events')
      .column('key_id')
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('agent_key_events').execute();
    await db.schema.dropTable('agent_management_keys').execute();
    await db.schema.dropTable('agent_keys').execute();
    await db.schema
      .alterTable('workspaces')
      .dropColumn('agent_access_enabled')
      .execute();
  },
};
