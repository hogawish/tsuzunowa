import { sql, type Migration } from 'kysely';

// 3 is AccountStatus.Suspended and 2 is AccountStatus.Unverified. Migrations
// keep the numbers so that they never change with the application.
export const createAccountSuspensions: Migration = {
  up: async (db) => {
    await db.schema
      .createTable('account_suspensions')
      .addColumn('sequence', 'bigserial', (col) => col.primaryKey())
      .addColumn('account_id', 'varchar(30)', (col) => col.notNull())
      .addColumn('previous_status', 'integer', (col) => col.notNull())
      .addColumn('suspended_by', 'varchar(30)')
      .addColumn('suspended_at', 'timestamptz', (col) => col.notNull())
      .addColumn('resumed_by', 'varchar(30)')
      .addColumn('resumed_at', 'timestamptz')
      .execute();
    await sql`CREATE UNIQUE INDEX account_suspensions_open_idx
      ON account_suspensions(account_id) WHERE resumed_at IS NULL`.execute(db);

    // The database holds these two rules itself, so that every way of signing
    // in follows them, including ones added later and older server versions.
    await sql`CREATE FUNCTION keep_account_suspended() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM account_suspensions
          WHERE account_id = OLD.id AND resumed_at IS NULL) THEN
          RAISE EXCEPTION 'account is suspended' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END; $$`.execute(db);
    await sql`CREATE TRIGGER trg_keep_account_suspended
      BEFORE UPDATE OF status ON accounts FOR EACH ROW
      WHEN (OLD.status = 3 AND NEW.status <> 3)
      EXECUTE FUNCTION keep_account_suspended()`.execute(db);

    await sql`CREATE FUNCTION refuse_suspended_device() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        -- The lock makes a sign-in and a suspension wait for each other.
        PERFORM 1 FROM accounts
          WHERE id = NEW.account_id AND status = 3 FOR SHARE;
        IF FOUND THEN
          RAISE EXCEPTION 'account is suspended' USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END; $$`.execute(db);
    await sql`CREATE TRIGGER trg_refuse_suspended_device
      BEFORE INSERT ON devices FOR EACH ROW
      EXECUTE FUNCTION refuse_suspended_device()`.execute(db);
  },
  down: async (db) => {
    await sql`DROP TRIGGER trg_refuse_suspended_device ON devices`.execute(db);
    await sql`DROP FUNCTION refuse_suspended_device()`.execute(db);
    await sql`DROP TRIGGER trg_keep_account_suspended ON accounts`.execute(db);
    await sql`DROP FUNCTION keep_account_suspended()`.execute(db);
    // An older server does not know the status. Unverified is the closest one
    // that refuses a password sign-in in every verification mode.
    await sql`UPDATE accounts SET status = 2 WHERE status = 3`.execute(db);
    await db.schema.dropTable('account_suspensions').execute();
  },
};
