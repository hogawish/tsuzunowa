import type { Migration } from 'kysely';

export const createContentReviews: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('content_reviews')
      .addColumn('id', 'varchar(36)', (c) => c.primaryKey())
      .addColumn('workspace_id', 'varchar(30)', (c) =>
        c.notNull().references('workspaces.id').onDelete('cascade')
      )
      .addColumn('node_id', 'varchar(30)', (c) =>
        c.notNull().references('nodes.id').onDelete('cascade')
      )
      .addColumn('target_space_id', 'varchar(30)', (c) =>
        c.notNull().references('nodes.id').onDelete('cascade')
      )
      .addColumn('version', 'integer', (c) => c.notNull())
      .addColumn('status', 'varchar(24)', (c) => c.notNull())
      .addColumn('snapshot', 'jsonb', (c) => c.notNull())
      .addColumn('submitted_by', 'varchar(30)', (c) => c.notNull())
      .addColumn('submitted_at', 'timestamptz', (c) => c.notNull())
      .addColumn('decided_by', 'varchar(30)')
      .addColumn('decided_at', 'timestamptz')
      .addColumn('comment', 'text', (c) => c.notNull().defaultTo(''))
      .addColumn('published_node_id', 'varchar(30)')
      .addUniqueConstraint('content_review_version', ['node_id', 'version'])
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('content_reviews').execute();
  },
};
