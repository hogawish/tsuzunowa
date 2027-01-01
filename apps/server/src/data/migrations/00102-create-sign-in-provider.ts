import { type Migration, sql } from 'kysely';

export const createSignInProvider: Migration = {
  up: async (db) => {
    // `active` is what people sign in with. `draft` changes nothing until a
    // server operator has signed in with it.
    await sql`CREATE TABLE sign_in_provider (
      id integer PRIMARY KEY CHECK (id = 1),
      version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
      active jsonb,
      connection_id varchar(36),
      secret text,
      secret_set_at timestamptz,
      draft jsonb,
      draft_secret text,
      draft_version integer NOT NULL DEFAULT 0,
      CHECK ((active IS NULL) = (connection_id IS NULL)),
      CHECK ((active IS NULL) = (secret IS NULL))
    )`.execute(db);
    await sql`INSERT INTO sign_in_provider (id) VALUES (1)`.execute(db);

    // A person at the provider is the pair of issuer and subject. An email
    // address can move to somebody else.
    await sql`CREATE TABLE account_identities (
      account_id varchar(30) NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      issuer text NOT NULL,
      subject text NOT NULL,
      stable_id text NOT NULL,
      linked_at timestamptz NOT NULL,
      linked_by varchar(30),
      last_sign_in_at timestamptz NOT NULL,
      last_connection_id varchar(36) NOT NULL,
      PRIMARY KEY (issuer, subject),
      UNIQUE (account_id, issuer)
    )`.execute(db);

    // People the provider let in whose account only an operator can point out.
    await sql`CREATE TABLE account_link_requests (
      id varchar(36) PRIMARY KEY,
      issuer text NOT NULL,
      subject text NOT NULL,
      stable_id text NOT NULL,
      name text,
      email text NOT NULL,
      email_trusted boolean NOT NULL,
      connection_id varchar(36) NOT NULL,
      requested_at timestamptz NOT NULL,
      UNIQUE (issuer, subject)
    )`.execute(db);

    await sql`CREATE TABLE operator_sign_in_links (
      account_id varchar(30) PRIMARY KEY REFERENCES accounts(id)
        ON DELETE CASCADE,
      token_hash text NOT NULL,
      created_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL
    )`.execute(db);

    await sql`CREATE TABLE sign_in_provider_audit (
      sequence integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
      action varchar(16) NOT NULL,
      actor_account_id varchar(30),
      subject_account_id varchar(30),
      fields jsonb NOT NULL,
      changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`.execute(db);

    await sql`ALTER TABLE devices
      ADD COLUMN sign_in_method varchar(16),
      ADD COLUMN provider_connection_id varchar(36),
      ADD COLUMN provider_confirmed_at timestamptz,
      ADD COLUMN expires_at timestamptz`.execute(db);

    // The access history says what kind of change it was, never an address.
    await sql`
      CREATE FUNCTION record_access_sign_in_provider() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        PERFORM access_history_add('sign_in_provider', NULL,
          CASE WHEN NEW.subject_account_id IS NOT NULL THEN 'account' END,
          NEW.subject_account_id, NEW.subject_account_id, 'server', NULL,
          jsonb_build_object('signInProvider', ''),
          jsonb_build_object('signInProvider', NEW.action,
            'fields', NEW.fields));
        RETURN NULL;
      END; $$`.execute(db);
    await sql`
      CREATE TRIGGER trg_record_access_sign_in_provider
      AFTER INSERT ON sign_in_provider_audit FOR EACH ROW
      EXECUTE FUNCTION record_access_sign_in_provider()`.execute(db);
  },
  down: async (db) => {
    await db.schema.dropTable('sign_in_provider_audit').execute();
    await sql`DROP FUNCTION record_access_sign_in_provider()`.execute(db);
    await db.schema.dropTable('operator_sign_in_links').execute();
    await db.schema.dropTable('account_link_requests').execute();
    await db.schema.dropTable('account_identities').execute();
    await db.schema.dropTable('sign_in_provider').execute();
    // Sessions that were to end by themselves would otherwise stay.
    await sql`DELETE FROM devices WHERE expires_at IS NOT NULL`.execute(db);
    await sql`ALTER TABLE devices
      DROP COLUMN sign_in_method,
      DROP COLUMN provider_connection_id,
      DROP COLUMN provider_confirmed_at,
      DROP COLUMN expires_at`.execute(db);
  },
};
