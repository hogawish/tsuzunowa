import { sql, type Migration } from 'kysely';

/**
 * Server operators that are not named in the configuration, and the link with
 * which the first of them registers.
 */
export const createServerSetup: Migration = {
  async up(db) {
    await db.schema
      .createTable('server_operators')
      .addColumn('account_id', 'varchar(30)', (column) =>
        column.primaryKey().references('accounts.id').onDelete('cascade')
      )
      // Empty for the operator who registered with the setup link.
      .addColumn('added_by', 'varchar(30)')
      .addColumn('added_at', 'timestamptz', (column) =>
        column.notNull().defaultTo(sql`now()`)
      )
      .execute();
    await sql`CREATE FUNCTION record_access_server_operators() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      DECLARE
        v_role jsonb := '{"role": "operator"}';
      BEGIN
        IF TG_OP = 'INSERT' THEN
          PERFORM access_history_add('server_operator', NULL, 'account',
            NEW.account_id, NEW.account_id, 'server', NULL, NULL, v_role);
        ELSE
          PERFORM access_history_add('server_operator', NULL, 'account',
            OLD.account_id, OLD.account_id, 'server', NULL, v_role, NULL);
        END IF;
        RETURN NULL;
      END; $$`.execute(db);
    await sql`CREATE TRIGGER trg_record_access_server_operators
      AFTER INSERT OR DELETE ON server_operators FOR EACH ROW
      EXECUTE FUNCTION record_access_server_operators()`.execute(db);

    // One row. Only a hash of the link's secret is kept, until it is used.
    await sql`CREATE TABLE server_setup (
      id integer PRIMARY KEY CHECK (id = 1),
      state varchar(16) NOT NULL CHECK (state IN ('new', 'waiting', 'done')),
      token_hash text,
      completed_at timestamptz,
      CHECK ((state = 'waiting') = (token_hash IS NOT NULL))
    )`.execute(db);
    // A server that people already use has nothing to set up.
    await sql`INSERT INTO server_setup (id, state)
      SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM accounts)
        THEN 'done' ELSE 'new' END`.execute(db);
  },
  async down(db) {
    await db.schema.dropTable('server_setup').execute();
    await db.schema.dropTable('server_operators').execute();
    await sql`DROP FUNCTION record_access_server_operators()`.execute(db);
  },
};
