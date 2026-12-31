import { Kysely, Migration, Migrator, sql } from 'kysely';

import {
  WorkspaceDatabaseSchema,
  workspaceDatabaseMigrations,
} from '@colanode/client/databases/workspace';
import { LibraryError } from '@colanode/client/services/libraries/library-types';
import { IdType } from '@colanode/core';

interface LibraryTrashTable {
  /** The node that was deleted. What it held is in library_trash_nodes. */
  id: string;
  name: string | null;
  type: string;
  parent_id: string | null;
  /** The block that showed the node in the body of its parent. */
  parent_block: string | null;
  deleted_at: string;
}

interface LibraryTrashNodeTable {
  id: string;
  trash_id: string;
  depth: number;
  root_id: string;
  attributes: string;
  local_revision: string;
  server_revision: string;
  created_at: string;
  created_by: string;
  updated_at: string | null;
  updated_by: string | null;
  has_document: number | null;
  state: Uint8Array | null;
  state_revision: string | null;
}

interface LibraryTrashDocumentTable {
  id: string;
  content: string;
  local_revision: string;
  server_revision: string;
  created_at: string;
  created_by: string;
  updated_at: string | null;
  updated_by: string | null;
  last_opened_at: string | null;
  state: Uint8Array | null;
  state_revision: string | null;
}

interface LibraryHandoffTable {
  id: string;
  /** The page that is on its way to a shared workspace. */
  node_id: string;
  name: string;
}

interface LibraryHandoffNodeTable {
  /** That page, or anything below it. */
  node_id: string;
  handoff_id: string;
}

export interface LibraryDatabaseSchema extends WorkspaceDatabaseSchema {
  library_handoffs: LibraryHandoffTable;
  library_handoff_nodes: LibraryHandoffNodeTable;
  library_trash: LibraryTrashTable;
  library_trash_nodes: LibraryTrashNodeTable;
  library_trash_documents: LibraryTrashDocumentTable;
}

const createTrash: Migration = {
  up: async (db) => {
    await sql`
      create table library_trash (
        id text primary key not null,
        name text,
        type text not null,
        parent_id text,
        parent_block text,
        deleted_at text not null
      )
    `.execute(db);
    await sql`
      create table library_trash_nodes (
        id text primary key not null,
        trash_id text not null references library_trash (id),
        depth integer not null,
        root_id text not null,
        attributes text not null,
        local_revision integer not null,
        server_revision integer not null,
        created_at text not null,
        created_by text not null,
        updated_at text,
        updated_by text,
        has_document integer,
        state blob,
        state_revision integer
      )
    `.execute(db);
    await sql`
      create index library_trash_nodes_trash_id_index
        on library_trash_nodes (trash_id)
    `.execute(db);
    await sql`
      create table library_trash_documents (
        id text primary key not null,
        content text not null,
        local_revision integer not null,
        server_revision integer not null,
        created_at text not null,
        created_by text not null,
        updated_at text,
        updated_by text,
        last_opened_at text,
        state blob,
        state_revision integer
      )
    `.execute(db);
  },
};

const createHandoffs: Migration = {
  up: async (db) => {
    await sql`
      create table library_handoffs (
        id text primary key not null,
        node_id text not null,
        name text not null
      )
    `.execute(db);
    await sql`
      create table library_handoff_nodes (
        node_id text primary key not null,
        handoff_id text not null references library_handoffs (id)
      )
    `.execute(db);
  },
};

export const libraryDatabaseMigrations: Record<string, Migration> = {
  '00001-create-trash': createTrash,
  '00002-create-handoffs': createHandoffs,
};

/**
 * Whatever is being handed over must stay as it was read. Many services write
 * to a page, so the database itself refuses it. These are made at every start,
 * and not by a migration: a table that is made anew loses them.
 */
const guards = [
  { table: 'node_updates', event: 'insert', node: 'new.node_id' },
  { table: 'document_updates', event: 'insert', node: 'new.document_id' },
  // A new space is in nothing, except in a library that is moved as a whole.
  {
    table: 'nodes',
    event: 'insert',
    node: `coalesce(new.parent_id, (
      select node_id from library_handoff_nodes
        where node_id like '%${IdType.Workspace}' limit 1
    ))`,
  },
  { table: 'nodes', event: 'update of attributes', node: 'new.parent_id' },
  { table: 'library_trash_nodes', event: 'insert', node: 'new.id' },
];

const guardHandoffs = (db: AnyDatabase): Promise<void> =>
  db.transaction().execute(async (trx) => {
    for (const [index, { table, event, node }] of guards.entries()) {
      const name = sql.raw(`library_handoff_guard_${index}`);
      // One of an earlier version may look at less.
      await sql`drop trigger if exists ${name}`.execute(trx);
      await sql`
        create trigger ${name}
          after ${sql.raw(event)} on ${sql.table(table)}
          when ${sql.raw(node)} in (select node_id from library_handoff_nodes)
          begin
            select raise(abort, 'This is being moved to a server workspace.');
          end
      `.execute(trx);
    }
  });

type AnyDatabase = Kysely<LibraryDatabaseSchema>;
type Migrations = Record<string, Migration>;

/**
 * The workspace tables are the ones every client uses. What only a library
 * has is numbered apart from them, so neither list waits for the other.
 */
const steps = (workspace: Migrations, library: Migrations) => [
  { table: 'kysely_migration', migrations: workspace },
  { table: 'library_migration', migrations: library },
];

const appliedMigrations = async (db: AnyDatabase, table: string) => {
  const exists = await sql`
    select 1 from sqlite_master where type = 'table' and name = ${table}
  `.execute(db);
  if (exists.rows.length === 0) return [];
  const { rows } = await sql<{ name: string }>`
    select name from ${sql.table(table)}
  `.execute(db);
  return rows.map(({ name }) => name);
};

/** Says whether the database is new, current, behind this app or ahead of it. */
export const readLibraryVersion = async (
  db: AnyDatabase,
  workspace: Migrations = workspaceDatabaseMigrations,
  library: Migrations = libraryDatabaseMigrations
): Promise<'empty' | 'current' | 'behind' | 'ahead'> => {
  let applied = 0;
  let known = 0;
  for (const { table, migrations } of steps(workspace, library)) {
    const names = await appliedMigrations(db, table);
    if (names.some((name) => !(name in migrations))) return 'ahead';
    applied += names.length;
    known += Object.keys(migrations).length;
  }
  if (applied === 0) return 'empty';
  return applied === known ? 'current' : 'behind';
};

export const migrateLibrary = async (
  db: AnyDatabase,
  workspace: Migrations = workspaceDatabaseMigrations,
  library: Migrations = libraryDatabaseMigrations
): Promise<void> => {
  // As in every workspace: what is deleted is overwritten in the file.
  await sql`pragma secure_delete = on`.execute(db);
  for (const { table, migrations } of steps(workspace, library)) {
    const { error } = await new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(migrations) },
      migrationTableName: table,
      migrationLockTableName: `${table}_lock`,
    }).migrateToLatest();
    if (error) throw error;
  }
  if (library === libraryDatabaseMigrations) await guardHandoffs(db);
};

/** Throws unless SQLite finds the whole file sound. */
export const checkLibraryDatabase = async (
  db: AnyDatabase,
  full = false
): Promise<void> => {
  const { rows } = await (
    full ? sql`pragma integrity_check(1)` : sql`pragma quick_check(1)`
  ).execute(db);
  const found = Object.values((rows[0] ?? {}) as Record<string, unknown>)[0];
  if (found !== 'ok') {
    throw new LibraryError(
      'damaged',
      'The database of this workspace is damaged.'
    );
  }
};

/**
 * Keeps the database to this process and makes each change reach the disk
 * before it counts as saved. SQLite gives the lock back when the process
 * ends, however it ends.
 */
export const claimLibraryDatabase = async (db: AnyDatabase): Promise<void> => {
  await sql`pragma synchronous = full`.execute(db);
  await sql`pragma locking_mode = exclusive`.execute(db);
  await db.connection().execute(async (connection) => {
    await sql`begin immediate`.execute(connection);
    await sql`commit`.execute(connection);
  });
};

/** Names what SQLite reports in its own words, from whichever driver. */
export const asLibraryError = (error: unknown): unknown => {
  if (error instanceof LibraryError) return error;
  const text = String(error);
  if (/database is locked|busy/i.test(text)) {
    return new LibraryError(
      'in_use',
      'This workspace is open in another window of the app.',
      { cause: error }
    );
  }
  if (/malformed|not a database|corrupt/i.test(text)) {
    return new LibraryError(
      'damaged',
      'The database of this workspace is damaged.',
      { cause: error }
    );
  }
  return error;
};

/** Writes a consistent copy of the open database to a file that is not there. */
export const snapshotLibraryDatabase = async (
  db: AnyDatabase,
  path: string
): Promise<void> => {
  await sql`vacuum into ${path}`.execute(db);
};
