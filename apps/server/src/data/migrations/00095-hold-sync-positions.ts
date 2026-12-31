import { sql, type Migration } from 'kysely';

/*
 * A revision is handed out before its transaction commits, so a lower one can
 * become visible after a higher one. A device that has read past it is never
 * sent it. So a transaction says, for as long as it runs, from which revision
 * on it writes in a Space, and readers stop there.
 *
 * It says so with two shared advisory locks, which nobody ever waits for: one
 * that spells the revision, and one for each Space. PostgreSQL lets go of them
 * after the commit is visible, also when the connection or the server is lost.
 *
 * First keys, as pairs of integers:
 *   0x54600000 + stream * 256 + the upper bits of the revision
 *   0x54610000 + stream
 */
const positions = 0x54600000;
const scopes = 0x54610000;

const syncStreams = [
  // The numbers are part of the locks. Keep them.
  { stream: 1, table: 'node_updates' },
  { stream: 2, table: 'document_updates' },
  { stream: 3, table: 'node_tombstones' },
  { stream: 4, table: 'node_reactions' },
  { stream: 5, table: 'node_interactions' },
  { stream: 6, table: 'collaborations' },
  { stream: 7, table: 'users' },
] as const;

type Db = Parameters<Migration['up']>[0];
type Table = (typeof syncStreams)[number]['table'];

const next = (table: Table) =>
  sql`nextval(${sql.lit(`${table}_revision_sequence`)})`;

const hold = (table: Table, held: boolean) => {
  if (!held) return sql``;
  const { stream } = syncStreams.find((entry) => entry.table === table)!;
  // Members and their access are read for a whole workspace.
  const scope =
    table === 'users' || table === 'collaborations'
      ? sql`NEW.workspace_id`
      : sql`NEW.root_id`;
  return sql`PERFORM hold_sync_position(${sql.lit(stream)},
    ${sql.lit(`${table}_revision_sequence`)}, ${scope});`;
};

// See the migrations 00046 and 00065. A writer that waits here must not have
// taken its revision yet.
const waitForRoot = sql`
  PERFORM 1 FROM node_paths
  WHERE ancestor_id = NEW.root_id AND descendant_id = NEW.root_id
    AND workspace_id = NEW.workspace_id
  FOR SHARE;
`;

const setRevisionFunctions = async (db: Db, held: boolean) => {
  for (const [name, table] of [
    ['update_node_update_revision', 'node_updates'],
    ['update_node_reaction_revision', 'node_reactions'],
    ['update_node_interaction_revision', 'node_interactions'],
    ['update_collaboration_revision', 'collaborations'],
    ['update_user_revision', 'users'],
  ] as const)
    await sql`
      CREATE OR REPLACE FUNCTION ${sql.raw(name)}() RETURNS TRIGGER AS $$
      BEGIN
        ${hold(table, held)}
        NEW.revision = ${next(table)};
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `.execute(db);

  await sql`
    CREATE OR REPLACE FUNCTION fn_assign_node_insert_revision()
    RETURNS TRIGGER AS $$
    BEGIN
      ${waitForRoot}
      IF NEW.revision IS NULL THEN
        ${hold('node_updates', held)}
        NEW.revision = ${next('node_updates')};
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE OR REPLACE FUNCTION fn_assign_document_insert_revision()
    RETURNS TRIGGER AS $$
    BEGIN
      ${waitForRoot}
      IF EXISTS (
        SELECT 1 FROM nodes
        WHERE id = NEW.document_id AND root_id <> NEW.root_id
      ) THEN
        RAISE EXCEPTION 'The document moved to another Space.'
          USING ERRCODE = 'serialization_failure';
      END IF;
      IF NEW.revision IS NULL THEN
        ${hold('document_updates', held)}
        NEW.revision = ${next('document_updates')};
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `.execute(db);

  for (const table of ['node_interactions', 'node_reactions'] as const)
    await sql`
      CREATE OR REPLACE FUNCTION fn_place_${sql.raw(table)}()
      RETURNS TRIGGER AS $$
      BEGIN
        ${waitForRoot}
        NEW.root_id = coalesce(
          (SELECT root_id FROM nodes WHERE id = NEW.node_id), NEW.root_id);
        ${hold(table, held)}
        NEW.revision = ${next(table)};
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `.execute(db);
};

const numberedByDefault = [
  'node_tombstones',
  'collaborations',
  'users',
] as const;

// What is being written now was numbered without a word.
const waitForWriters = async (db: Db) => {
  for (const { table } of syncStreams)
    await sql`LOCK TABLE ${sql.table(table)} IN SHARE ROW EXCLUSIVE MODE`.execute(
      db
    );
};

export const holdSyncPositions: Migration = {
  async up(db) {
    await sql`
      CREATE FUNCTION hold_sync_position(
        stream integer, revisions regclass, scope text
      ) RETURNS void AS $$
      DECLARE
        setting text := 'tsuzunowa.sync_scope_' || stream;
        held text := nullif(current_setting(setting, true), '');
        last_taken bigint;
      BEGIN
        IF held = scope THEN
          RETURN;
        END IF;
        IF held IS NULL THEN
          -- Every revision this transaction takes from now on is higher.
          last_taken := coalesce(pg_sequence_last_value(revisions), 0);
          PERFORM pg_advisory_xact_lock_shared(
            ${sql.lit(positions)} + stream * 256 + (last_taken >> 32)::integer,
            -- The lower 32 bits as a signed integer.
            (((last_taken & 4294967295) + 2147483648) % 4294967296
              - 2147483648)::integer);
          -- Readers wait for this transaction, so it must not outlive a
          -- server that is gone or hangs.
          IF current_setting('idle_in_transaction_session_timeout') = '0' THEN
            PERFORM set_config(
              'idle_in_transaction_session_timeout', '2min', true);
          END IF;
        END IF;
        PERFORM pg_advisory_xact_lock_shared(
          ${sql.lit(scopes)} + stream, hashtext(scope));
        PERFORM set_config(setting, scope, true);
      END;
      $$ LANGUAGE plpgsql;

      -- The last revision up to which nothing can be missing any more, and
      -- whether somebody is writing below the ones already handed out. Without
      -- a scope it is that of all of them. What is read by it must be read in
      -- a later statement, whose snapshot has everything that had ended here.
      CREATE FUNCTION read_sync_position(
        stream integer, revisions regclass, scope text,
        OUT last_revision bigint, OUT is_held boolean
      ) AS $$
      DECLARE
        first_held bigint;
      BEGIN
        -- Before the locks: a revision handed out later is above it.
        last_revision := coalesce(pg_sequence_last_value(revisions), 0);
        WITH held AS MATERIALIZED (
          SELECT virtualtransaction, classid::bigint AS key,
            objid::bigint AS value
          FROM pg_locks
          WHERE locktype = 'advisory' AND objsubid = 2
            AND database = (
              SELECT oid FROM pg_database WHERE datname = current_database())
            AND classid::bigint BETWEEN ${sql.lit(positions)}
              AND ${sql.lit(scopes)} + 255
        )
        SELECT min(
          ((key - ${sql.lit(positions)} - stream * 256) << 32) | value
        ) INTO first_held FROM held
        WHERE key BETWEEN ${sql.lit(positions)} + stream * 256
            AND ${sql.lit(positions)} + stream * 256 + 255
          AND (scope IS NULL OR virtualtransaction IN (
            SELECT virtualtransaction FROM held
            WHERE key = ${sql.lit(scopes)} + stream
              AND value = hashtext(scope)::bigint & 4294967295
          ));
        is_held := coalesce(first_held < last_revision, false);
        IF is_held THEN
          last_revision := first_held;
        END IF;
      END;
      $$ LANGUAGE plpgsql;
    `.execute(db);

    await waitForWriters(db);
    await setRevisionFunctions(db, true);
    // A default is worked out before any trigger could hold the position.
    for (const table of numberedByDefault)
      await sql`
        ALTER TABLE ${sql.table(table)} ALTER COLUMN revision DROP DEFAULT;

        CREATE FUNCTION fn_assign_${sql.raw(table)}_insert_revision()
        RETURNS TRIGGER AS $$
        BEGIN
          IF NEW.revision IS NULL THEN
            ${hold(table, true)}
            NEW.revision = ${next(table)};
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;

        CREATE TRIGGER trg_assign_${sql.raw(table)}_insert_revision
        BEFORE INSERT ON ${sql.table(table)}
        FOR EACH ROW
        EXECUTE FUNCTION fn_assign_${sql.raw(table)}_insert_revision();
      `.execute(db);
  },
  async down(db) {
    for (const table of numberedByDefault)
      await sql`
        DROP TRIGGER trg_assign_${sql.raw(table)}_insert_revision
          ON ${sql.table(table)};
        DROP FUNCTION fn_assign_${sql.raw(table)}_insert_revision();
        ALTER TABLE ${sql.table(table)} ALTER COLUMN revision
          SET DEFAULT ${next(table)};
      `.execute(db);
    await setRevisionFunctions(db, false);
    await sql`
      DROP FUNCTION read_sync_position(integer, regclass, text);
      DROP FUNCTION hold_sync_position(integer, regclass, text);
    `.execute(db);
  },
};
