import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, sql, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { buildPageSearchQuery } from '@colanode/client/lib/page-search';
import { ArchiveService } from '@colanode/client/services/workspaces/archive-service';
import { FileAheadService } from '@colanode/client/services/workspaces/file-ahead-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { DownloadStatus } from '@colanode/client/types';
import {
  FileStatus,
  generateId,
  getNodeModel,
  IdType,
  type DatabaseAheadNode,
  type FileAheadInput,
  type FileAheadOutput,
  type NodeAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const rootId = generateId(IdType.Space);
const [liveId, topId, childId, grandchildId] = Array.from({ length: 4 }, () =>
  generateId(IdType.Page)
) as [string, string, string, string];
const createdAt = '2026-12-01T00:00:00.000Z';

const page = (id: string, parentId: string, name: string) => {
  const attributes: NodeAttributes = { type: 'page', parentId, name };
  const doc = new YDoc();
  doc.update(getNodeModel('page').attributesSchema, attributes);
  return {
    id,
    rootId,
    revision: '5',
    state: encodeState(doc.getState()),
    hasDocument: false,
    createdAt,
    createdBy: 'owner',
    updatedAt: null,
    updatedBy: null,
  } satisfies DatabaseAheadNode;
};
const pages = [
  page(liveId, rootId, 'Live'),
  page(topId, rootId, 'Finished'),
  page(childId, topId, 'Chapter'),
  page(grandchildId, childId, 'Section'),
];
const parents = new Map([
  [childId, topId],
  [grandchildId, childId],
  [topId, rootId],
  [liveId, rootId],
]);

const build = async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(query) {
          const statement = sqlite.prepare(query);
          return {
            reader: statement.columns().length > 0,
            run: (args) => statement.run(...(args as SQLInputValue[])),
            all: (args) => statement.all(...(args as SQLInputValue[])),
            iterate: (args) => statement.iterate(...(args as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();
  await sql`create table metadata (namespace text, key text, value text)`.execute(
    database
  );

  const server = { down: false };
  const post = vi.fn((_path: string, options: { json: FileAheadInput }) => ({
    json: async (): Promise<FileAheadOutput> => {
      if (server.down) throw new Error('offline');
      const { by, ids } = options.json;
      const wanted = new Set(ids);
      if (by === 'node')
        for (const id of wanted) {
          const parent = parents.get(id);
          if (parent && parent !== rootId) wanted.add(parent);
        }
      return {
        nodes: pages.filter(({ id }) =>
          wanted.has(by === 'children' ? parents.get(id)! : id)
        ),
        left: [],
        after: null,
      };
    },
  }));
  const open = new Set<string>();
  const unstoredEdits = new Set<string>();
  const entries = new Map<string, unknown>();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'owner',
    accountId: 'account',
    syncOpenDocuments: true,
    account: {
      client: { post },
      app: {
        meta: { type: 'web' },
        path: { workspaceFiles: () => '/files' },
        database,
        metadata: {
          set: async (namespace: string, key: string, value: unknown) => {
            entries.set(key, value);
            await sql`insert into metadata values (${namespace}, ${key}, ${JSON.stringify(value)})`.execute(
              database
            );
          },
          delete: async (_namespace: string, key: string) => {
            entries.delete(key);
          },
        },
      },
      server: { server: { attributes: { archives: true } } },
    },
    collaborations: { getCollaboration: () => ({}) },
    documents: { unstoredEdits },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
    synchronizer: {
      isAnyOpen: (ids: string[]) => ids.some((id) => open.has(id)),
      leavesOutFiles: () => false,
      leavesOutAnyFiles: () => false,
      isReadingAny: () => false,
    },
  };
  const service = workspace as unknown as WorkspaceService;
  Object.assign(workspace, {
    nodes: new NodeService(service),
    files: new FileService(service),
    fileAhead: new FileAheadService(service),
    archives: new ArchiveService(service),
  });
  const always = () => true;
  await service.nodes.createNodesAhead(pages, always, always);
  const held = async () =>
    new Set(
      (await database.selectFrom('nodes').select('id').execute()).map(
        (row) => row.id
      )
    );
  const archive = (archived = true) =>
    service.archives.syncServerArchive({
      nodeId: topId,
      rootId,
      revision: '1',
      archivedAt: archived ? createdAt : null,
      archivedBy: 'owner',
    });
  /** Starts the app again, up to where the server has said what is archived. */
  const startAgain = async () => {
    const next = new ArchiveService(service);
    await next.init();
    await next.removeLeftContents(rootId);
  };
  return {
    archive,
    database,
    entries,
    held,
    open,
    post,
    server,
    service,
    startAgain,
    unstoredEdits,
    workspace,
  };
};

let f: Awaited<ReturnType<typeof build>>;
beforeEach(async () => {
  f = await build();
});
afterEach(() => f.database.destroy());

const all = new Set([liveId, topId, childId, grandchildId]);
const outside = new Set([liveId, topId]);

it('removes what is archived, and keeps the archived item to name it', async () => {
  await f.archive();
  expect(await f.held()).toEqual(outside);
  for (const table of ['node_states', 'document_states'] as const) {
    const rows = await f.database.selectFrom(table).select('id').execute();
    expect(rows.map((row) => row.id)).not.toContain(childId);
  }
  // It is not a deletion: a restore brings the same nodes back.
  expect(
    await f.database.selectFrom('tombstones').selectAll().execute()
  ).toEqual([]);
  expect(f.entries.get(topId)).toEqual({ rootId, at: createdAt, by: 'owner' });
});

it('keeps what was written here until it is sent, and what is above it', async () => {
  await f.database
    .insertInto('node_updates')
    .values({
      id: 'update',
      node_id: grandchildId,
      data: new Uint8Array([1]),
      created_at: createdAt,
    })
    .execute();
  const queue = (type: string, data: object) =>
    f.database
      .insertInto('mutations')
      .values({
        id: type,
        type,
        data: JSON.stringify(data),
        created_at: createdAt,
        retries: 0,
      } as never)
      .execute();
  const sent = () => f.database.deleteFrom('mutations').execute();
  const updates = () =>
    f.database.selectFrom('node_updates').select('id').execute();
  await queue('node.update', { nodeId: grandchildId });
  await f.archive();
  expect(await f.held()).toEqual(all);
  await sent();
  await queue('node.edit', { nodeId: grandchildId });
  await f.startAgain();
  expect(await f.held()).toEqual(all);
  await sent();
  await queue('document.update', { documentId: grandchildId });
  await f.startAgain();
  expect(await f.held()).toEqual(all);
  expect(await updates()).toHaveLength(1);

  // The server has taken it. It is not sent back from inside an archive, so
  // the update is still listed as open here.
  await sent();
  await queue('node.interaction.seen', { nodeId: grandchildId });
  await f.startAgain();
  expect(await f.held()).toEqual(outside);
  expect(await updates()).toEqual([]);
});

it('keeps the text of an edit that could not be stored yet', async () => {
  f.unstoredEdits.add(childId);
  await f.archive();
  expect(await f.held()).toEqual(new Set([...outside, childId]));
});

it('keeps a file the server does not have, also when its upload is not listed', async () => {
  const setStatus = (status: FileStatus) =>
    sql`update nodes set attributes = json_set(attributes, '$.status', ${status})
      where id = ${grandchildId}`.execute(f.database);
  await setStatus(FileStatus.Pending);
  await f.database
    .insertInto('local_files')
    .values({
      id: grandchildId,
      version: 'version',
      path: '/files/one.png',
      created_at: createdAt,
      opened_at: createdAt,
      download_status: DownloadStatus.Completed,
      download_progress: 100,
      download_retries: 0,
    })
    .execute();
  await f.archive();
  expect(await f.held()).toEqual(all);
  await setStatus(FileStatus.Ready);
  await f.archive();
  expect(await f.held()).toEqual(outside);
});

it('removes nothing at a start before the server has said what is archived', async () => {
  f.open.add(grandchildId);
  await f.archive();
  f.open.clear();
  // Restored while this device was away, and all of it is here.
  const next = new ArchiveService(f.service);
  await next.init();
  expect(next.ids).toEqual([topId]);
  expect(await f.held()).toEqual(all);
  await next.syncServerArchive({
    nodeId: topId,
    rootId,
    revision: '2',
    archivedAt: null,
    archivedBy: 'owner',
  });
  await next.removeLeftContents(rootId);
  expect(await f.held()).toEqual(all);
});

it('leaves an open page alone until the next start', async () => {
  f.open.add(grandchildId);
  await f.archive();
  expect(await f.held()).toEqual(all);
  f.open.clear();
  await f.startAgain();
  expect(await f.held()).toEqual(outside);
});

it('reads an archived page level by level while it is open', async () => {
  await f.archive();
  expect(await f.service.archives.open(liveId)).toBe('skipped');
  f.server.down = true;
  expect(await f.service.archives.open(topId)).toBe('failed');
  f.server.down = false;
  expect(await f.service.archives.open(topId)).toBe('ready');
  expect(await f.held()).toEqual(new Set([...outside, childId]));
  expect(await f.service.archives.open(childId)).toBe('ready');
  expect(await f.held()).toEqual(all);
});

it('finds a link into an archive, every time it is gone again', async () => {
  await f.archive();
  for (let round = 0; round < 2; round++) {
    expect(await f.service.fileAhead.fetch('node', grandchildId)).toBe('ready');
    expect(await f.held()).toEqual(all);
    await f.archive();
    expect(await f.held()).toEqual(outside);
  }
  expect(await f.service.fileAhead.fetch('node', generateId(IdType.Page))).toBe(
    'missing'
  );
});

it('asks for no missing link where nothing is archived', async () => {
  const lost = generateId(IdType.Page);
  expect(await f.service.fileAhead.fetch('node', lost)).toBe('skipped');
  await f.archive();
  await f.archive(false);
  expect(await f.service.fileAhead.fetch('node', lost)).toBe('skipped');
  expect(f.post).not.toHaveBeenCalled();
  expect(f.entries.size).toBe(0);
});

it('forgets the archives of a space that was lost', async () => {
  await f.archive();
  await f.service.archives.forget(rootId);
  expect(f.service.archives.hasAny()).toBe(false);
  expect(f.entries.size).toBe(0);
});

it('forgets an archive that was deleted', async () => {
  await f.archive();
  f.service.archives.noteDeleted(liveId);
  expect(f.service.archives.ids).toEqual([topId]);
  f.service.archives.noteDeleted(topId);
  expect(f.service.archives.hasAny()).toBe(false);
  expect(f.entries.size).toBe(0);
});

it('keeps all of it in an app that does not read text on opening', async () => {
  f.workspace.syncOpenDocuments = false;
  await f.archive();
  expect(await f.held()).toEqual(all);
  expect(f.entries.has(topId)).toBe(true);
  expect(await f.service.archives.open(topId)).toBe('skipped');
});

it('does not offer an archive as a place to link to', async () => {
  const search = async (archived: string[]) => {
    const { sql: text, parameters } = buildPageSearchQuery({
      searchQuery: 'e',
      exclude: [],
      limit: 10,
      archived,
    });
    const { rows } = await f.database.executeQuery<{ id: string }>({
      sql: text,
      parameters,
      query: { kind: 'RawNode' },
    } as never);
    return rows.map((row) => row.id);
  };
  expect(await search([])).toContain(grandchildId);
  expect(await search([topId])).toEqual([liveId]);
});
