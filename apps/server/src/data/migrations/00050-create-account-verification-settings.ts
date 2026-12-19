import { sql, type Migration } from 'kysely';

export const createAccountVerificationSettings: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('account_verification_settings')
      .addColumn('id', 'integer', (col) => col.primaryKey())
      .addColumn('mode', 'varchar(16)')
      .addColumn('version', 'integer', (col) => col.notNull().defaultTo(0))
      .addCheckConstraint('verification_settings_singleton', sql`id = 1`)
      .addCheckConstraint(
        'verification_settings_mode',
        sql`mode in ('automatic', 'email', 'manual')`
      )
      .execute();
    await db
      .insertInto('account_verification_settings')
      .values({ id: 1 })
      .execute();
    await db.schema
      .createTable('account_verification_settings_audit')
      .addColumn('version', 'integer', (col) => col.primaryKey())
      .addColumn('previous_mode', 'varchar(16)', (col) => col.notNull())
      .addColumn('new_mode', 'varchar(16)', (col) => col.notNull())
      .addColumn('actor_account_id', 'varchar(30)', (col) => col.notNull())
      .addColumn('changed_at', 'timestamptz', (col) => col.notNull())
      .execute();
  },
  down: async (db) => {
    await db.schema.dropTable('account_verification_settings_audit').execute();
    await db.schema.dropTable('account_verification_settings').execute();
  },
};
