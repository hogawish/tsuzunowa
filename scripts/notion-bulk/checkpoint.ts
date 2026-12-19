import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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

export async function withCheckpoint<T>(
  directory: string,
  run: (db: DatabaseSync) => Promise<T>
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, 'migration.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST')
        throw new Error(
          'This run is locked. Verify the prior process has exited before removing migration.lock.'
        );
      throw error;
    }
  );
  let db: DatabaseSync | undefined;
  try {
    await lock.writeFile(String(process.pid) + '\n');
    db = new DatabaseSync(join(directory, 'migration.sqlite'));
    // A run writes a row for every node, body update and attachment it
    // finishes. Under the default journal each of those rows is its own
    // disk sync, which for a large archive is hours of waiting on the disk
    // rather than on the server. The write-ahead log syncs when it is
    // checkpointed instead. A crash can then lose the last transactions,
    // which costs the resume a batch the server answers as already done; it
    // cannot leave the file torn.
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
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
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL,
        location TEXT, hash TEXT
      );
      CREATE INDEX IF NOT EXISTS node_files ON files(owner);
      CREATE INDEX IF NOT EXISTS pending_files ON files(hash) WHERE hash IS NULL;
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
    return await run(db);
  } finally {
    db?.close();
    await lock.close();
    await unlink(lockPath);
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
