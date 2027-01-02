import { sql, type Kysely, type Migration } from 'kysely';

const access = `(purpose='access' AND membership_grant_id IS NULL)`;
const membership = `(purpose='membership' AND workspace_id IS NOT NULL AND membership_grant_id IS NOT NULL)`;
const backupStatus = `(purpose='backup-status' AND workspace_id IS NULL AND membership_grant_id IS NULL)`;

const allow = async (db: Kysely<unknown>, ...purposes: string[]) => {
  await sql`ALTER TABLE agent_management_keys DROP CONSTRAINT agent_management_key_purpose`.execute(
    db
  );
  await sql`ALTER TABLE agent_management_keys ADD CONSTRAINT agent_management_key_purpose CHECK (${sql.raw(
    purposes.join(' OR ')
  )})`.execute(db);
};

/** Management keys that can read how the backup is doing, and nothing else. */
export const addBackupStatusKeys: Migration = {
  up: (db) => allow(db, access, membership, backupStatus),
  down: async (db) => {
    // The older server would take such a key for one that manages everything.
    await sql`DELETE FROM agent_management_keys WHERE purpose='backup-status'`.execute(
      db
    );
    await allow(db, access, membership);
  },
};
