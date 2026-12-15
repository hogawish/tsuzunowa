import type { Migration } from 'kysely';

export const createSpaceInvitations: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('space_invitations')
      .addColumn('space_id', 'varchar(30)', (col) =>
        col.notNull().references('nodes.id').onDelete('cascade')
      )
      .addColumn('email', 'varchar(256)', (col) => col.notNull())
      .addColumn('token_hash', 'varchar(64)', (col) => col.notNull().unique())
      .addColumn('inviter_id', 'varchar(30)', (col) =>
        col.notNull().references('users.id').onDelete('cascade')
      )
      .addColumn('role', 'varchar(12)', (col) => col.notNull())
      .addColumn('expires_at', 'timestamptz', (col) => col.notNull())
      .addPrimaryKeyConstraint('space_invitations_pkey', ['space_id', 'email'])
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('space_invitations').execute();
  },
};
