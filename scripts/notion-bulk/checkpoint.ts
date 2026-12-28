import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import type { Mutation, NodeAttributes } from '@colanode/core';

export type PlannedNode = {
  id: string;
  path: string;
  parent_id: string;
  attrs: string;
  created: number;
  /** The Notion ID the node was planned from, when the path does not carry one. */
  source_id: string | null;
};

export type BodyMutation = Extract<Mutation, { type: 'document.update' }>;

export type PlannedFile = {
  id: string;
  owner: string;
  path: string;
  size: number;
  location: string | null;
  hash: string | null;
  upload_started: number;
};

/** Replace a harvested JSON checkpoint only after the new file is complete. */
export async function saveHarvestCheckpoint(path: string, value: unknown) {
  const data = JSON.stringify(value, null, 2);
  if (data === undefined) throw new Error('Invalid harvest checkpoint.');
  const temporary = path + '.' + randomUUID() + '.tmp';
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/** Only ESRCH proves that a process no longer exists. */
function processExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return true;
    if (code === 'EPERM') return false;
    throw new Error('Could not check whether process ' + pid + ' has exited.', {
      cause: error,
    });
  }
}

export async function withCheckpoint<T>(
  directory: string,
  run: (db: DatabaseSync) => Promise<T>
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return withSqliteGuard(
    join(directory, 'migration.guard.sqlite'),
    'This run is locked by another migration process.',
    () => runCheckpoint(directory, run)
  );
}

/**
 * Hold a stable OS-backed lock from before PID recovery until after cleanup.
 * Never delete the guard database, even if a previous process was stopped.
 */
export async function withSqliteGuard<T>(
  path: string,
  lockedMessage: string,
  run: () => Promise<T>,
  { waitForLock = false }: { waitForLock?: boolean } = {}
) {
  const guard = new DatabaseSync(path, { timeout: 0 });
  try {
    while (true) {
      try {
        guard.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        const code = (error as { errcode?: number }).errcode;
        if (code !== 5 && code !== 6) throw error;
        if (!waitForLock) throw new Error(lockedMessage);
        // A shared cache may take time to publish a very large ZIP part.
        // Waiting asynchronously lets another task in this process finish
        // its filesystem work and release the SQLite guard.
        await delay(100);
      }
    }
    return await run();
  } finally {
    guard.close();
  }
}

/**
 * Take a PID lock file, recovering one a departed process left behind. The
 * caller writes its own PID into the returned handle and removes the file
 * when it is done with it.
 */
export async function claimLock(
  lockPath: string,
  labels: { subject: string; taken: string } = {
    subject: 'This run',
    taken: 'Another run took this checkpoint. Try again.',
  }
) {
  const name = basename(lockPath);
  const claim = () => open(lockPath, 'wx', 0o600);
  const retryClaim = () =>
    claim().catch((again: NodeJS.ErrnoException) => {
      if (again.code === 'EEXIST') throw new Error(labels.taken);
      throw again;
    });
  // A run that is stopped leaves its lock behind, and every run after it is
  // refused until somebody clears the file by hand. The lock names the
  // process that took it: once that process is gone, so is the reason to
  // refuse. A lock that names no process is left for a person to judge.
  return claim().catch(async (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    let held: string;
    try {
      held = (await readFile(lockPath, 'utf8')).trim();
    } catch (readError) {
      // A legacy runner may have released the lock since our first claim.
      if ((readError as NodeJS.ErrnoException).code === 'ENOENT')
        return retryClaim();
      throw readError;
    }
    const pid = Number(held);
    if (
      !/^[1-9]\d*$/.test(held) ||
      !Number.isSafeInteger(pid) ||
      pid > 0x7fffffff
    )
      throw new Error(
        labels.subject +
          ' is locked, and ' +
          name +
          ' does not say by which process. Verify no other run is going before removing it.'
      );
    if (!processExited(pid))
      throw new Error(
        labels.subject +
          ' is locked by process ' +
          pid +
          ', which is still running.'
      );
    await unlink(lockPath).catch((removal: NodeJS.ErrnoException) => {
      if (removal.code !== 'ENOENT') throw removal;
    });
    return retryClaim();
  });
}

async function runCheckpoint<T>(
  directory: string,
  run: (db: DatabaseSync) => Promise<T>
) {
  const lockPath = join(directory, 'migration.lock');
  const lock = await claimLock(lockPath);
  let db: DatabaseSync | undefined;
  try {
    await lock.writeFile(String(process.pid) + '\n');
    db = new DatabaseSync(join(directory, 'migration.sqlite'));
    // Batch accepted mutations into a single durable WAL commit. Keep plan
    // identities and upload intents durable before issuing remote writes,
    // including across an OS crash or power loss.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, parent_id TEXT NOT NULL,
        attrs TEXT NOT NULL, body TEXT, created INTEGER NOT NULL DEFAULT 0, saved INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS child_nodes ON nodes(parent_id);
      -- Apply asks for the next unsent nodes over and over. Without this the
      -- ones already sent are read and skipped every time, so the last batch
      -- of a million-node run reads the whole table to find nothing.
      CREATE INDEX IF NOT EXISTS pending_nodes ON nodes(created) WHERE created=0;
      CREATE TABLE IF NOT EXISTS body_updates (
        node_id TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL,
        saved INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (node_id, position)
      );
      CREATE INDEX IF NOT EXISTS pending_body_updates ON body_updates(saved) WHERE saved=0;
      CREATE TABLE IF NOT EXISTS destination_links (node_id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
        location TEXT, hash TEXT
      );
      -- What an unfinished verification has already found in order, so the
      -- next one carries on from there. Emptied when a verification ends.
      CREATE TABLE IF NOT EXISTS verify_checks (id TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS icons (
        node_id TEXT PRIMARY KEY, path TEXT NOT NULL, avatar TEXT
      );
      -- Which container shows which image. Its body is planned without the
      -- icon, and gets one more update once the server has named the image.
      CREATE TABLE IF NOT EXISTS callout_icons (
        block_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, path TEXT NOT NULL, avatar TEXT
      );
      CREATE INDEX IF NOT EXISTS pending_callout_icons ON callout_icons(path)
        WHERE avatar IS NULL;
      -- The export can hold the same image at several paths.
      CREATE TABLE IF NOT EXISTS uploaded_icons (hash TEXT PRIMARY KEY, avatar TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS node_files ON files(owner);
      CREATE INDEX IF NOT EXISTS pending_files ON files(hash) WHERE hash IS NULL;
      CREATE TABLE IF NOT EXISTS zip_source_entries (
        virtual_path TEXT PRIMARY KEY, source_sha TEXT NOT NULL, archive_path TEXT NOT NULL,
        canonical_path TEXT NOT NULL, notion_id TEXT, entry_kind TEXT NOT NULL,
        state TEXT NOT NULL, size INTEGER NOT NULL,
        UNIQUE(source_sha, archive_path)
      );
      CREATE INDEX IF NOT EXISTS zip_source_identity ON zip_source_entries(notion_id)
        WHERE notion_id IS NOT NULL;
    `);
    // Upgrade successful or interrupted plans from the first preview.
    const { user_version } = db.prepare('PRAGMA user_version').get()!;
    if (user_version === 0) {
      db.exec(`
        BEGIN;
        INSERT INTO body_updates (node_id, position, payload, saved)
          SELECT id, 0, body, saved FROM nodes WHERE body IS NOT NULL ORDER BY rowid;
        PRAGMA user_version = 2;
        COMMIT;
      `);
    }
    if (user_version === 0 || user_version === 2) {
      // Older versions did not journal the POST. Only the first pending
      // attachment could have been in flight.
      db.exec(`
        BEGIN;
        ALTER TABLE files ADD COLUMN upload_started INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE files ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
        UPDATE files SET verified=1 WHERE hash IS NOT NULL;
        UPDATE files SET upload_started=1
          WHERE rowid=(SELECT rowid FROM files WHERE hash IS NULL ORDER BY rowid LIMIT 1);
        PRAGMA user_version = 3;
        COMMIT;
      `);
    }
    if (user_version === 0 || user_version === 2 || user_version === 3) {
      // An inline database has no ID in its path: keep the one the archive
      // marked it with, so a later enrichment can find it in Notion.
      db.exec(`
        BEGIN;
        ALTER TABLE nodes ADD COLUMN source_id TEXT;
        PRAGMA user_version = 4;
        COMMIT;
      `);
    }
    if (Number(user_version) < 5) db.exec('PRAGMA user_version = 5');
    return await run(db);
  } finally {
    try {
      db?.close();
    } finally {
      try {
        await lock.close();
      } finally {
        await unlink(lockPath);
      }
    }
  }
}

/**
 * Writes the rows of one batch under a single commit, so a batch costs one
 * disk sync instead of one for each row. Never hold this open across an
 * await: the checkpoint has one connection, and a second writer would sit
 * inside the first one's transaction.
 */
export function commit(db: DatabaseSync, write: () => void) {
  db.exec('BEGIN');
  try {
    write();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Forget how far an unfinished verification got. Call inside a commit. */
export function forgetVerifyChecks(db: DatabaseSync) {
  db.exec('DELETE FROM verify_checks');
  db.exec("DELETE FROM meta WHERE name='verify-started'");
}

/** Whether this run has written anything to a destination yet. */
export function hasMigrationWrites(db: DatabaseSync) {
  return !!db
    .prepare(
      `SELECT 1 WHERE EXISTS (SELECT 1 FROM nodes WHERE created=1 OR saved=1)
       OR EXISTS (SELECT 1 FROM body_updates WHERE saved=1)
       OR EXISTS (SELECT 1 FROM files WHERE upload_started=1 OR location IS NOT NULL OR hash IS NOT NULL)`
    )
    .get();
}

/**
 * Throw away a plan so another can be built in its place. Every node is
 * given a new identity each time a plan is drawn, so a second plan on top
 * of the first would leave the first one's nodes behind with nothing
 * pointing at them. Preserve the source binding and harvest-in-progress
 * marker, and remove the metadata describing the discarded plan.
 */
export function clearPlan(db: DatabaseSync) {
  commit(db, () => {
    if (meta(db, 'destination') || hasMigrationWrites(db))
      throw new Error('Cannot replace a plan with existing migration writes.');
    db.exec('DELETE FROM destination_links');
    db.exec('DELETE FROM body_updates');
    db.exec('DELETE FROM files');
    db.exec('DELETE FROM icons');
    db.exec('DELETE FROM callout_icons');
    db.exec('DELETE FROM uploaded_icons');
    db.exec('DELETE FROM nodes');
    db.exec('DELETE FROM zip_source_entries');
    forgetVerifyChecks(db);
    db.exec(
      "DELETE FROM meta WHERE name IN ('summary', 'database-column-types', 'verification', 'portableDestination', 'source-roots')"
    );
  });
}

export function requireCompletedPlan(db: DatabaseSync) {
  if (meta(db, 'pendingHarvestPlan'))
    throw new Error(
      'Plan with harvest is incomplete. Resume plan --harvest with the same ZIP, configuration and output.'
    );
  requireVerifiedZipChecks(db);
  requireConsistentSources(db);
}

/** Conflicting snapshots never become an arbitrary winner during apply. */
export function requireConsistentSources(db: DatabaseSync) {
  const conflicts = meta<{ sourceConflicts?: unknown }>(
    db,
    'summary'
  )?.sourceConflicts;
  if (
    conflicts !== undefined &&
    (!Array.isArray(conflicts) || conflicts.length)
  )
    throw new Error(
      'Source ZIP variants conflict. Review the source differences and choose a consistent input set in a new output directory.'
    );
}

export function meta<T>(db: DatabaseSync, name: string): T | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE name=?').get(name);
  return row ? (JSON.parse(String(row.value)) as T) : undefined;
}

export function putMeta(db: DatabaseSync, name: string, value: unknown) {
  db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(
    name,
    JSON.stringify(value)
  );
}

/**
 * What a plan took from the ZIP cache rather than checking itself, as its
 * checkpoint records it. null means the run stopped before it knew.
 */
export type SkippedZipChecks = {
  format: number;
  sourceHash: number | null;
  parts: number | null;
};

/** Older previews recorded only the hold, so their skipped counts are unknown. */
export function unverifiedZipChecks(
  db: DatabaseSync
): SkippedZipChecks | undefined {
  return (
    meta<SkippedZipChecks>(db, 'unverifiedChecks') ??
    (meta(db, 'unverifiedZipPlan')
      ? { format: 1, sourceHash: null, parts: null }
      : undefined)
  );
}

const skippedCount = (value: number | null) =>
  value === null ? 'unknown' : String(value);

/**
 * A preview-only plan may be read and compared, never written from. The
 * mark lives in the checkpoint, so removing the JSON cache does not turn
 * such a plan back into an applicable one.
 */
export function requireVerifiedZipChecks(db: DatabaseSync) {
  const skipped = unverifiedZipChecks(db);
  if (!skipped) return;
  throw new Error(
    'This plan was drawn with --reuse-zip-checks and is preview-only. Checks taken from the cache instead of made — source hash: ' +
      skippedCount(skipped.sourceHash) +
      ', wrapped parts: ' +
      skippedCount(skipped.parts) +
      '. Run plan without --reuse-zip-checks before applying or preparing repairs.'
  );
}

export function requireCheckedZip(db: DatabaseSync) {
  if (meta(db, 'pendingZipCheck')) {
    throw new Error(
      'ZIP check incomplete or failed. Some nodes may already exist. Review the destination and restore the planned ZIP, then run apply --confirm-zip-recovery.'
    );
  }
}

export function attributes(row: PlannedNode) {
  return JSON.parse(row.attrs) as NodeAttributes;
}

export function* bodyMutations(db: DatabaseSync, nodeId: string) {
  for (const row of db
    .prepare(
      'SELECT payload FROM body_updates WHERE node_id=? ORDER BY position'
    )
    .iterate(nodeId)) {
    yield JSON.parse(String(row.payload)) as BodyMutation;
  }
}
