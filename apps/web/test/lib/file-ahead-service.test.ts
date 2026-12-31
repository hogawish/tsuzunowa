import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, sql, SqliteDialect } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import {
  FileAheadService,
  filesOnOpenCursorKey,
} from '@colanode/client/services/workspaces/file-ahead-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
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
const pageId = generateId(IdType.Page);
const createdAt = '2026-12-01T00:00:00.000Z';

const whole = (
  id: string,
  attributes: NodeAttributes,
  revision = '5'
): DatabaseAheadNode => {
  const doc = new YDoc();
  doc.update(getNodeModel(attributes.type).attributesSchema, attributes);
  return {
    id,
    rootId,
    revision,
    state: encodeState(doc.getState()),
    hasDocument: false,
    createdAt,
    createdBy: 'owner',
    updatedAt: null,
    updatedBy: null,
  };
};
const buildFile = () =>
  whole(generateId(IdType.File), {
    type: 'file',
    parentId: pageId,
    name: 'picture.png',
    originalName: 'picture.png',
    mimeType: 'image/png',
    extension: '.png',
    subtype: 'image',
    size: 10,
    version: '1',
    status: FileStatus.Ready,
  });

const build = async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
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

  const server = { files: [] as DatabaseAheadNode[], down: false };
  let reached = () => {};
  const post = vi.fn((_path: string, options: { json: FileAheadInput }) => ({
    json: async (): Promise<FileAheadOutput> => {
      reached();
      if (server.down) throw new Error('offline');
      const { by, ids } = options.json;
      return {
        nodes: server.files.filter(
          (file) => by === 'parent' || ids.includes(file.id)
        ),
        left: [],
        after: null,
      };
    },
  }));
  const get = vi.fn((_path: string) => ({
    json: async () => {
      if (server.down) throw new Error('offline');
      return { revision: '70' };
    },
  }));
  const access = { granted: true };
  const attributes = { filesOnOpen: true as boolean | undefined };
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'owner',
    accountId: 'account',
    account: {
      client: { post, get },
      app: { meta: { type: 'web' } },
      server: { server: { attributes } },
    },
    collaborations: {
      getCollaboration: () => (access.granted ? {} : undefined),
    },
    nodeCounters: {
      checkCountersForCreatedNode: async () => {},
      checkCountersForDeletedNode: async () => {},
    },
  } as unknown as WorkspaceService;
  const leftOut = new Set([rootId]);
  const reading = { now: false };
  const service = new FileAheadService(workspace);
  Object.assign(workspace, {
    nodes: new NodeService(workspace),
    fileAhead: service,
    synchronizer: {
      leavesOutFiles: (id: string) => leftOut.has(id),
      leavesOutAnyFiles: () => leftOut.size > 0,
      isReadingAny: () => reading.now,
    },
  });
  const always = () => true;
  await workspace.nodes.createNodesAhead(
    [whole(pageId, { type: 'page', parentId: rootId, name: 'Page' })],
    always,
    always
  );
  const heldFiles = async () =>
    (
      await database
        .selectFrom('nodes')
        .select('id')
        .where('type', '=', 'file')
        .execute()
    ).map((row) => row.id);
  const setCursor = (key: string, value: string) =>
    database
      .insertInto('cursors')
      .values({ key, value, created_at: createdAt })
      .execute();
  return {
    database,
    workspace,
    service,
    server,
    post,
    get,
    access,
    attributes,
    leftOut,
    reading,
    heldFiles,
    setCursor,
    onRequest: (listener: () => void) => (reached = listener),
  };
};

let f: Awaited<ReturnType<typeof build>>;
beforeEach(async () => {
  f = await build();
});
afterEach(() => f.database.destroy());

it('keeps the position it began with', async () => {
  expect(await f.service.chooseStart(rootId)).toBe('70');
  f.server.down = true;
  expect(await f.service.chooseStart(rootId)).toBe('70');
  expect(await new FileAheadService(f.workspace).chooseStart(rootId)).toBe(
    '70'
  );
  expect(f.get).toHaveBeenCalledTimes(1);
});

it('goes on reading everything where that was begun', async () => {
  await f.setCursor(`${rootId}.node.updates`, '12');
  expect(await f.service.chooseStart(rootId)).toBeUndefined();
  expect(f.get).not.toHaveBeenCalled();
});

/** A file made on this device, which has not come back from the server. */
const makeHere = async () => {
  const file = { ...buildFile(), revision: '0' };
  const always = () => true;
  await f.workspace.nodes.createNodesAhead([file], always, always);
  return file.id;
};

it('leaves out no file that was made here before the first sync', async () => {
  await makeHere();
  expect(await f.service.chooseStart(rootId)).toBeUndefined();
  // Nothing is noted, so a start after a cut-off comes to the same.
  expect(await f.service.chooseStart(rootId)).toBeUndefined();
});

it('asks for a file made here that an earlier version left out', async () => {
  const catchUp = vi
    .spyOn(f.workspace.nodes, 'catchUpNodes')
    .mockResolvedValue();
  await f.service.chooseStart(rootId);
  expect(catchUp).not.toHaveBeenCalled();
  const id = await makeHere();
  expect(await f.service.chooseStart(rootId)).toBe('70');
  expect(catchUp).toHaveBeenCalledWith([id]);
});

it('reads everything from a server that does not hand files over', async () => {
  f.attributes.filesOnOpen = undefined;
  expect(await f.service.chooseStart(rootId)).toBeUndefined();
});

it('leaves no position behind that an earlier version would go on from', () => {
  expect(filesOnOpenCursorKey(rootId)).not.toBe(`${rootId}.node.updates`);
});

it('asks once for what a page holds, and never again', async () => {
  const files = [buildFile(), buildFile()];
  f.server.files = files;
  expect(await f.service.fetch('parent', pageId)).toBe('ready');
  expect((await f.heldFiles()).sort()).toEqual(
    files.map(({ id }) => id).sort()
  );
  f.server.down = true;
  expect(await f.service.fetch('parent', pageId)).toBe('ready');
  expect(f.post).toHaveBeenCalledTimes(1);
});

it('asks again for a file that could not be stored, and only for its page', async () => {
  const otherPage = generateId(IdType.Page);
  const always = () => true;
  await f.workspace.nodes.createNodesAhead(
    [whole(otherPage, { type: 'page', parentId: rootId, name: 'Other' })],
    always,
    always
  );
  const [refused, stored] = [buildFile(), buildFile()];
  f.server.files = [refused, stored];
  await sql
    .raw(
      `CREATE TEMP TRIGGER refuse_file BEFORE INSERT ON nodes
       WHEN NEW.id = '${refused.id}'
       BEGIN SELECT RAISE(ABORT, 'refused'); END`
    )
    .execute(f.database);
  expect(
    await Promise.all([
      f.service.fetch('parent', pageId),
      f.service.fetch('parent', otherPage),
    ])
  ).toEqual(['failed', 'ready']);
  expect(await f.service.fetch('id', refused.id)).toBe('failed');
  // The others are here all the same.
  expect(await f.heldFiles()).toEqual([stored.id]);

  await sql`DROP TRIGGER refuse_file`.execute(f.database);
  expect(await f.service.fetch('parent', pageId)).toBe('ready');
  expect(await f.heldFiles()).toHaveLength(2);
});

it('puts the files of one page in one request', async () => {
  const files = [buildFile(), buildFile(), buildFile()];
  f.server.files = files;
  expect(
    await Promise.all(
      [...files, files[0]!].map(({ id }) => f.service.fetch('id', id))
    )
  ).toEqual(['ready', 'ready', 'ready', 'ready']);
  expect(f.post).toHaveBeenCalledTimes(1);
});

it('does not ask for a file by itself when its page has just brought it', async () => {
  const file = buildFile();
  f.server.files = [file];
  expect(
    await Promise.all([
      f.service.fetch('parent', pageId),
      f.service.fetch('id', file.id),
    ])
  ).toEqual(['ready', 'ready']);
  expect(f.post).toHaveBeenCalledTimes(1);
});

it('tells a file that is gone from one it could not ask for', async () => {
  const file = buildFile();
  expect(await f.service.fetch('id', file.id)).toBe('missing');
  f.server.down = true;
  expect(await f.service.fetch('id', file.id)).toBe('failed');
  expect(await f.service.fetch('parent', pageId)).toBe('failed');
  f.server.down = false;
  f.server.files = [file];
  expect(await f.service.fetch('id', file.id)).toBe('ready');
});

it('asks for nothing in a space that is read whole', async () => {
  f.leftOut.clear();
  f.leftOut.add('other');
  expect(await f.service.fetch('parent', pageId)).toBe('skipped');
  f.leftOut.clear();
  expect(await f.service.fetch('id', 'file')).toBe('skipped');
  expect(f.post).not.toHaveBeenCalled();
});

it('asks for a late file by itself where files come with the sync', async () => {
  const file = buildFile();
  f.server.files = [file];
  f.leftOut.clear();
  f.reading.now = true;
  expect(await f.service.fetch('parent', pageId)).toBe('skipped');
  expect(await f.service.fetch('id', file.id)).toBe('ready');
  f.server.down = true;
  // Without an answer it is not called gone.
  expect(await f.service.fetch('id', buildFile().id)).toBe('failed');
});

it('asks on behalf of a screen that only looks here', async () => {
  const [held, named] = [buildFile(), buildFile()];
  f.server.files = [held, named];
  const compare = (field: string, value: unknown) => ({
    field: [field],
    operator: 'eq' as const,
    value,
  });
  // The children of a page in the sidebar are not a question about files.
  f.service.noteQuery([compare('parentId', pageId)]);
  f.service.noteQuery([compare('id', pageId)]);
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(f.post).not.toHaveBeenCalled();

  f.service.noteQuery([compare('id', named.id)]);
  await vi.waitFor(async () => expect(await f.heldFiles()).toEqual([named.id]));
  f.service.noteQuery([compare('type', 'file'), compare('parentId', pageId)]);
  await vi.waitFor(async () => expect(await f.heldFiles()).toHaveLength(2));
});

it('writes nothing when access ends meanwhile', async () => {
  f.server.files = [buildFile()];
  f.onRequest(() => {
    f.access.granted = false;
    f.service.invalidate(rootId);
  });
  expect(await f.service.fetch('parent', pageId)).toBe('failed');
  expect(await f.heldFiles()).toEqual([]);
  // Access comes back: what was asked for before does not count as held.
  f.access.granted = true;
  f.onRequest(() => {});
  expect(await f.service.fetch('parent', pageId)).toBe('ready');
  expect(await f.heldFiles()).toHaveLength(1);
});

it('does not bring back a file deleted while the answer was on its way', async () => {
  const file = buildFile();
  f.server.files = [file];
  f.onRequest(() => f.service.noteDeleted(file.id));
  expect(await f.service.fetch('parent', pageId)).toBe('failed');
  expect(await f.heldFiles()).toEqual([]);
});

it('gets a left out file whole when a change to it arrives', async () => {
  const id = generateId(IdType.File);
  const doc = new YDoc();
  const schema = getNodeModel('file').attributesSchema;
  const attributes: NodeAttributes = {
    type: 'file',
    parentId: pageId,
    name: 'before.png',
    originalName: 'before.png',
    mimeType: 'image/png',
    extension: '.png',
    subtype: 'image',
    size: 10,
    version: '1',
    status: FileStatus.Ready,
  };
  const updates = [
    { revision: '5', data: doc.update(schema, attributes)! },
    {
      revision: '90',
      data: doc.update(schema, { ...attributes, name: 'after.png' })!,
    },
  ].map(({ revision, data }) => ({
    id: generateId(IdType.Update),
    nodeId: id,
    rootId,
    workspaceId: 'workspace',
    revision,
    data: encodeState(data),
    createdAt,
    createdBy: 'owner',
    mergedUpdates: null,
  }));
  f.post.mockImplementation(((_path: string, options: object) => ({
    json: async () => {
      const [{ after }] = (options as { json: { nodes: { after: string }[] } })
        .json.nodes as [{ after: string }];
      return {
        updates: updates.filter(
          (update) => BigInt(update.revision) > BigInt(after)
        ),
      };
    },
  })) as never);
  // The sync passed over the first one, and brings only the second.
  await f.workspace.nodes.syncServerNodeUpdate(updates[1]!);
  const file = await f.database
    .selectFrom('nodes')
    .select(['attributes', 'server_revision'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(file.attributes)).toMatchObject({
    name: 'after.png',
    parentId: pageId,
  });
  expect(String(file.server_revision)).toBe('90');
});

it('answers whoever waits when the workspace closes', async () => {
  const waiting = f.service.fetch('parent', pageId);
  f.service.invalidate();
  expect(await waiting).toBe('failed');
  expect(f.post).not.toHaveBeenCalled();
});
