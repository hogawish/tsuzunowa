import { sql, type Migration } from 'kysely';

export const addPartialSyncConsent: Migration = {
  async up(db) {
    // Existing reaching grants do not authorize delivery outside the Space.
    await db.schema
      .alterTable('page_shares')
      .addColumn('partial_sync_root_id', 'varchar(30)')
      .execute();

    await db.schema
      .createTable('group_partial_sync_consents')
      .addColumn('group_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('user_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('page_id', 'varchar(30)', (c) => c.notNull())
      .addColumn('root_id', 'varchar(30)', (c) => c.notNull())
      .addPrimaryKeyConstraint('group_partial_sync_consents_pk', [
        'group_id',
        'user_id',
        'page_id',
      ])
      .addForeignKeyConstraint(
        'group_partial_sync_consents_member',
        ['group_id', 'user_id'],
        'workspace_group_members',
        ['group_id', 'user_id'],
        (c) => c.onDelete('cascade')
      )
      .addForeignKeyConstraint(
        'group_partial_sync_consents_grant',
        ['group_id', 'page_id'],
        'workspace_group_grants',
        ['group_id', 'target_id'],
        (c) => c.onDelete('cascade')
      )
      .execute();

    await sql`CREATE INDEX group_partial_sync_consents_page
      ON group_partial_sync_consents (page_id, group_id)`.execute(db);
    await sql`CREATE INDEX group_partial_sync_consents_recipient
      ON group_partial_sync_consents (user_id, root_id)`.execute(db);
    await sql`CREATE FUNCTION clear_partial_sync_consent() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
      BEGIN
        IF TG_TABLE_NAME = 'page_shares' THEN
          NEW.partial_sync_root_id := NULL;
        ELSIF TG_TABLE_NAME = 'workspace_group_grants' THEN
          DELETE FROM group_partial_sync_consents
            WHERE group_id = NEW.group_id AND page_id = NEW.target_id;
        ELSE
          UPDATE page_shares SET partial_sync_root_id = NULL
            WHERE page_id = NEW.id AND partial_sync_root_id IS NOT NULL;
          DELETE FROM group_partial_sync_consents WHERE page_id = NEW.id;
        END IF;
        RETURN NEW;
      END; $$`.execute(db);
    await sql`CREATE TRIGGER clear_direct_partial_sync_consent
      BEFORE UPDATE OF include_everything ON page_shares FOR EACH ROW
      WHEN (NOT NEW.include_everything AND OLD.partial_sync_root_id IS NOT NULL)
      EXECUTE FUNCTION clear_partial_sync_consent()`.execute(db);
    await sql`CREATE TRIGGER clear_group_partial_sync_consent
      AFTER UPDATE OF include_everything ON workspace_group_grants FOR EACH ROW
      WHEN (OLD.include_everything AND NOT NEW.include_everything)
      EXECUTE FUNCTION clear_partial_sync_consent()`.execute(db);
    await sql`CREATE TRIGGER clear_moved_partial_sync_consent
      AFTER UPDATE OF root_id ON nodes FOR EACH ROW
      WHEN (OLD.root_id IS DISTINCT FROM NEW.root_id)
      EXECUTE FUNCTION clear_partial_sync_consent()`.execute(db);
  },
  async down(db) {
    await sql`DROP TRIGGER clear_moved_partial_sync_consent ON nodes`.execute(
      db
    );
    await sql`DROP TRIGGER clear_group_partial_sync_consent ON workspace_group_grants`.execute(
      db
    );
    await sql`DROP TRIGGER clear_direct_partial_sync_consent ON page_shares`.execute(
      db
    );
    await sql`DROP FUNCTION clear_partial_sync_consent()`.execute(db);
    await db.schema.dropTable('group_partial_sync_consents').execute();
    await db.schema
      .alterTable('page_shares')
      .dropColumn('partial_sync_root_id')
      .execute();
  },
};
