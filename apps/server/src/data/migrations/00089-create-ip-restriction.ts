import { type Migration, sql } from 'kysely';

export const createIpRestriction: Migration = {
  up: async (db) => {
    // While `confirm_by` is set, `previous` applies again once it has passed.
    await sql`CREATE TABLE ip_restriction_settings (
      id integer PRIMARY KEY CHECK (id = 1),
      version integer NOT NULL CHECK (version >= 0),
      enabled boolean NOT NULL,
      ranges jsonb NOT NULL,
      previous jsonb,
      confirm_by timestamptz,
      suspended boolean NOT NULL DEFAULT false,
      CHECK ((previous IS NULL) = (confirm_by IS NULL))
    )`.execute(db);
    await sql`INSERT INTO ip_restriction_settings (id, version, enabled, ranges)
      VALUES (1, 0, false, '[]')`.execute(db);
    await sql`CREATE TABLE ip_restriction_settings_audit (
      sequence serial PRIMARY KEY,
      action varchar(16) NOT NULL,
      actor_account_id varchar(30),
      previous jsonb NOT NULL,
      next jsonb NOT NULL,
      changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    )`.execute(db);

    await db.schema
      .alterTable('agent_keys')
      .addColumn('last_used_ip', 'text')
      .execute();
    await db.schema
      .alterTable('agent_management_keys')
      .addColumn('last_used_ip', 'text')
      .execute();

    // The access history says that the restriction changed, never the addresses.
    await sql`
      CREATE FUNCTION record_access_ip_restriction() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        PERFORM access_history_add('ip_restriction', NULL,
          NULL, NULL, NULL, 'server', NULL,
          jsonb_build_object('ipRestriction',
            NEW.action <> 'resumed' AND (NEW.previous->>'enabled')::boolean),
          jsonb_build_object('ipRestriction',
            NEW.action <> 'suspended' AND (NEW.next->>'enabled')::boolean,
            'ranges', CASE WHEN NEW.previous->'ranges' = NEW.next->'ranges'
              THEN 'same' ELSE 'changed' END));
        RETURN NULL;
      END; $$`.execute(db);
    await sql`
      CREATE TRIGGER trg_record_access_ip_restriction
      AFTER INSERT ON ip_restriction_settings_audit FOR EACH ROW
      WHEN (NEW.action <> 'confirmed')
      EXECUTE FUNCTION record_access_ip_restriction()`.execute(db);
  },
  down: async (db) => {
    await db.schema.dropTable('ip_restriction_settings_audit').execute();
    await sql`DROP FUNCTION record_access_ip_restriction()`.execute(db);
    await db.schema.dropTable('ip_restriction_settings').execute();
    await db.schema
      .alterTable('agent_management_keys')
      .dropColumn('last_used_ip')
      .execute();
    await db.schema
      .alterTable('agent_keys')
      .dropColumn('last_used_ip')
      .execute();
  },
};
