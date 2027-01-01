import { sql, type Migration } from 'kysely';

export const createAccountCaseRepairs: Migration = {
  async up(db) {
    await db.schema
      .createTable('account_case_repairs')
      .addColumn('source_id', 'varchar(30)', (c) => c.primaryKey())
      .addColumn('target_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('source_email', 'varchar(256)', (c) => c.notNull())
      .addColumn('target_email', 'varchar(256)', (c) => c.notNull())
      .addColumn('retired_email', 'varchar(256)', (c) => c.notNull())
      .addColumn('applied_at', 'timestamptz', (c) =>
        c.notNull().defaultTo(sql`now()`)
      )
      .addColumn('memberships', 'jsonb', (c) => c.notNull())
      .addColumn('source_member_ids', 'jsonb', (c) => c.notNull())
      .addColumn('undone_at', 'timestamptz')
      .execute();
  },
  async down(db) {
    const { rows } =
      await sql`select 1 from account_case_repairs limit 1`.execute(db);
    if (rows.length)
      throw new Error(
        'Keep the account recovery journal when rolling back the schema.'
      );
    await db.schema.dropTable('account_case_repairs').execute();
  },
};
