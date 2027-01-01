import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { HTTPError } from 'ky';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { afterEach, expect, it, vi } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import type { NodeDuplicateReport } from '@colanode/client/mutations';
import { DocumentService } from '@colanode/client/services/workspaces/document-service';
import { FileService } from '@colanode/client/services/workspaces/file-service';
import { MutationService } from '@colanode/client/services/workspaces/mutation-service';
import { NodeDuplicateService } from '@colanode/client/services/workspaces/node-duplicate-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import {
  accountWorkspacePaths,
  type WorkspaceService,
} from '@colanode/client/services/workspaces/workspace-service';
import {
  BODY_FORM,
  type Block,
  FileStatus,
  generateId,
  IdType,
  type Mutation,
  type NodeAttributes,
  type NodeRole,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { decodeState, encodeState, YDoc } from '@colanode/crdt';
import { WebPathService } from '@colanode/web/services/path-service';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const USER = generateId(IdType.User);
const WORKSPACE = generateId(IdType.Workspace);
const SPACE = generateId(IdType.Space);
const DATABASE = generateId(IdType.Database);

const open: Kysely<WorkspaceDatabaseSchema>[] = [];
afterEach(async () => {
  for (const database of open.splice(0)) await database.destroy();
});

const openDatabase = async () => {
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
  open.push(database);
  const { error } = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(error).toBeUndefined();
  return database;
};

const httpError = (status: number, headers?: Record<string, string>) =>
  new HTTPError(
    new Response(null, { status, headers }),
    new Request('http://localhost/'),
    {} as never
  );

const setup = async (role: NodeRole = 'editor') => {
  const database = await openDatabase();
  // What the server holds, by document and by file.
  const bodies = new Map<string, { revision: string; state: string }>();
  const remoteFiles = new Map<string, Uint8Array | Error>();
  const bytes = new Map<string, Uint8Array>();
  const server = { isAvailable: true, takesBodies: true };
  // Whether this device has received every node of the space.
  const synced = { all: true };

  const get = vi.fn((url: string) => {
    if (url.endsWith('/files/download-limits'))
      return { json: async () => ({ spaces: [] }) };
    const [, kind, id, part] =
      /\/(bodies|files)\/([^/?]+)(?:\/(\w+)|\?purpose=copy-in-space)?$/.exec(
        url
      )!;
    if (kind === 'files') {
      const file = remoteFiles.get(id!) ?? httpError(404);
      return file instanceof Error
        ? Promise.reject(file)
        : Promise.resolve(new Response(new Uint8Array(file)));
    }
    const body = bodies.get(id!);
    return {
      json: async () =>
        part === 'presence'
          ? { revision: body?.revision ?? null }
          : {
              mode: 'crdt',
              revision: body?.revision ?? null,
              state: body?.state ?? null,
            },
    };
  });
  const post = vi.fn(
    (url: string, options?: { json?: unknown }): { json: () => unknown } => ({
      json: async () =>
        url.endsWith('/bodies/snapshots')
          ? {
              snapshots: (options!.json as { ids: string[] }).ids.map((id) => ({
                id,
                revision: bodies.get(id)?.revision ?? null,
                state: bodies.get(id)?.state ?? null,
              })),
            }
          : { updates: [] },
    })
  );

  const fs = {
    makeDirectory: async () => {},
    exists: async (path: string) => bytes.has(path),
    copy: async (from: string, to: string) => {
      bytes.set(to, bytes.get(from)!);
    },
    delete: async (path: string) => {
      bytes.delete(path);
    },
    writeStream: vi.fn(async (path: string) => {
      const chunks: number[] = [];
      return new WritableStream<Uint8Array>({
        write: (chunk) => {
          chunks.push(...chunk);
        },
        close: () => {
          bytes.set(path, new Uint8Array(chunks));
        },
      });
    }),
    url: async () => null,
  };

  const addJob = vi.fn(async (_job: { type: string }) => {});
  const workspace = {
    database,
    workspaceId: WORKSPACE,
    userId: USER,
    paths: accountWorkspacePaths(new WebPathService(), USER),
    accountId: 'account',
    role: 'collaborator',
    status: 1,
    maxFileSize: null as string | null,
    account: {
      socket: { wake: () => undefined },
      token: 'token',
      server,
      client: { get, post },
      app: {
        fs,
        path: new WebPathService(),
        jobs: { addJob },
        metadata: {
          get: async (namespace: string) => ({
            value: String(namespace === 'sync.root.initial' && synced.all),
          }),
        },
      },
    },
    collaborations: {
      getGroupRoles: () => ({}),
      getCollaboration: () => ({ deleted_at: null }),
    },
    canReadCachedNode: async () => true,
    fetchesNodeStates: false,
  };
  const service = workspace as unknown as WorkspaceService;
  const nodes = new NodeService(service);
  const documents = new DocumentService(service);
  Object.assign(workspace, {
    nodes,
    documents,
    files: new FileService(service),
    mutations: new MutationService(service),
  });
  const duplicates = new NodeDuplicateService(service);

  const insert = async (
    id: string,
    attributes: Record<string, unknown> & { type: NodeAttributes['type'] },
    rootId = SPACE
  ) => {
    await database
      .insertInto('nodes')
      .values({
        id,
        root_id: rootId,
        attributes: JSON.stringify(attributes),
        created_at: '2026-01-02T03:04:05.000Z',
        created_by: 'someone-else',
        local_revision: '0',
        server_revision: '7',
      })
      .execute();
  };
  await insert(SPACE, {
    type: 'space',
    name: 'Studio',
    collaborators: { [USER]: role },
  });

  const saveBody = (id: string, content: RichTextContent) => {
    const doc = new YDoc();
    doc.update(richTextContentSchema, content);
    bodies.set(id, { revision: '3', state: encodeState(doc.getState()) });
  };
  /** Keeps the server's body on this device, as an opened page does. */
  const holdBody = async (id: string, revision: string) => {
    const state = decodeState(bodies.get(id)!.state);
    await database
      .insertInto('documents')
      .values({
        id,
        content: JSON.stringify(new YDoc(state).getObject()),
        local_revision: '0',
        server_revision: revision,
        created_at: '',
        created_by: 'someone-else',
      })
      .execute();
    await database
      .insertInto('document_states')
      .values({ id, revision, state })
      .execute();
  };
  const addFile = async (
    parentId: string,
    name: string,
    status = FileStatus.Ready
  ) => {
    const id = generateId(IdType.File);
    await insert(id, {
      type: 'file',
      subtype: 'image',
      parentId,
      name,
      originalName: name,
      mimeType: 'image/png',
      extension: '.png',
      size: 3,
      version: 'v1',
      status,
      uploadSha256: 'a'.repeat(64),
      metadata: { 'notion.id': 'imported-file' },
    });
    return id;
  };
  const duplicate = async (id: string, type = IdType.Page) => {
    const output = await duplicates.duplicate(id, generateId(type));
    expect(output.status).toBe('done');
    return output as { status: 'done' } & NodeDuplicateReport;
  };
  const node = async (id: string) => {
    const row = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    return { ...row, attributes: JSON.parse(row.attributes) };
  };
  const body = async (id: string) => {
    const row = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', id)
      .executeTakeFirst();
    return row ? (JSON.parse(row.content) as RichTextContent) : null;
  };
  const queued = async () =>
    (
      await database
        .selectFrom('mutations')
        .selectAll()
        .orderBy('id', 'asc')
        .execute()
    ).map((row) => ({ ...row, data: JSON.parse(row.data) }));
  const count = async () =>
    (await database.selectFrom('nodes').select('id').execute()).length;

  return {
    addFile,
    addJob,
    bodies,
    body,
    bytes,
    count,
    database,
    documents,
    duplicate,
    duplicates,
    fs,
    get,
    holdBody,
    insert,
    node,
    nodes,
    post,
    queued,
    remoteFiles,
    saveBody,
    server,
    synced,
    workspace,
  };
};

const block = (
  parentId: string,
  index: string,
  values: Partial<Block> = {}
): Block => ({
  id: generateId(IdType.Block),
  type: 'paragraph',
  parentId,
  index,
  ...values,
});
const text = (value: string) => [{ type: 'text', text: value }];
const content = (...blocks: Block[]): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(blocks.map((item) => [item.id, item])),
});
const ordered = (value: RichTextContent | null) =>
  Object.values(value!.blocks).sort((a, b) => (a.index < b.index ? -1 : 1));

const addPage = async (
  env: Awaited<ReturnType<typeof setup>>,
  attributes: Record<string, unknown> = {}
) => {
  const id = generateId(IdType.Page);
  await env.insert(id, {
    type: 'page',
    name: 'Shot list',
    avatar: 'icon-1',
    parentId: SPACE,
    metadata: {
      'notion.id': 'source-id',
      'notion.url': 'https://notion.example/source-id',
    },
    ...attributes,
  });
  return id;
};

it('copies a page beside the original without what belongs to the original', async () => {
  const env = await setup();
  const page = await addPage(env, { locked: true });
  const list = block(page, 'a1', { type: 'bulletList' });
  const item = block(list.id, 'a0', { type: 'listItem' });
  const line = block(item.id, 'a0', { content: text('Inside a list') });
  const first = block(page, 'a0', {
    content: [
      ...text('Hello '),
      { type: 'mention', attrs: { id: 'mention-1', target: 'member' } },
    ],
  });
  env.saveBody(page, content(first, list, item, line));

  const report = await env.duplicate(page);

  const copy = await env.node(report.nodeId);
  expect(copy.attributes).toEqual({
    type: 'page',
    name: 'Shot list (copy)',
    avatar: 'icon-1',
    parentId: SPACE,
  });
  expect(copy.created_by).toBe(USER);
  expect(copy.root_id).toBe(SPACE);
  expect(report).toMatchObject({
    missingFiles: [],
    skippedChildren: 0,
    sharesDatabases: false,
  });

  const blocks = (await env.body(report.nodeId))!.blocks;
  const sourceIds = new Set([first, list, item, line].map(({ id }) => id));
  expect(Object.keys(blocks)).toHaveLength(4);
  for (const [key, value] of Object.entries(blocks)) {
    expect(value.id).toBe(key);
    expect(sourceIds.has(key)).toBe(false);
    expect(
      value.parentId === report.nodeId || blocks[value.parentId]
    ).toBeTruthy();
  }
  const copiedLine = Object.values(blocks).find(
    (value) => value.content?.[0]?.text === 'Inside a list'
  )!;
  expect(blocks[copiedLine.parentId]!.type).toBe('listItem');
  const mention = Object.values(blocks)
    .flatMap((value) => value.content ?? [])
    .find((leaf) => leaf.type === 'mention')!;
  expect(mention.attrs!.target).toBe('member');
  expect(mention.attrs!.id).not.toBe('mention-1');
});

it('copies the widths of columns', async () => {
  const env = await setup();
  const page = await addPage(env);
  const list = block(page, 'a0', { type: 'columnList' });
  const left = block(list.id, 'a0', { type: 'column', attrs: { width: 0.5 } });
  const right = block(list.id, 'a1', { type: 'column', attrs: { width: 1.5 } });
  env.saveBody(
    page,
    content(list, left, block(left.id, 'a0'), right, block(right.id, 'a0'))
  );

  const report = await env.duplicate(page);

  expect(
    ordered(await env.body(report.nodeId))
      .filter(({ type }) => type === 'column')
      .map(({ attrs }) => attrs?.width)
  ).toEqual([0.5, 1.5]);
});

it('queues the page before its files and its body', async () => {
  const env = await setup();
  const page = await addPage(env);
  const files = [];
  for (let index = 0; index < 12; index++) {
    const id = await env.addFile(page, `still-${index}.png`);
    env.remoteFiles.set(id, new Uint8Array([1, 2, 3]));
    files.push(block(page, `a${index}`, { id, type: 'file' }));
  }
  env.saveBody(page, content(...files));

  const { nodeId } = await env.duplicate(page);

  const queue = await env.queued();
  expect(queue.map((row) => row.type)).toEqual([
    'node.create',
    ...files.map(() => 'node.create'),
    'document.update',
  ]);
  expect(queue[0]!.data.nodeId).toBe(nodeId);
  const sent = new YDoc(queue.at(-1)!.data.data).getObject<RichTextContent>();
  expect(sent).toEqual(await env.body(nodeId));
});

it('keeps the two bodies apart when either is edited', async () => {
  const env = await setup();
  const page = await addPage(env);
  const line = block(page, 'a0', { content: text('Original') });
  env.saveBody(page, content(line));
  // An edit of the original needs the original on this device.
  await env.holdBody(page, '3');
  const { nodeId } = await env.duplicate(page);
  const before = await env.body(nodeId);

  // Edit the original.
  const original = new YDoc(env.bodies.get(page)!.state);
  const edit = original.update(
    richTextContentSchema,
    content({ ...line, content: text('Changed later') })
  )!;
  await env.documents.updateDocument(page, edit, BODY_FORM);
  expect((await env.body(page))!.blocks[line.id]!.content![0]!.text).toBe(
    'Changed later'
  );
  expect(await env.body(nodeId)).toEqual(before);

  // Edit the copy.
  const [state] = (await env.queued()).filter(
    (row) => row.type === 'document.update' && row.data.documentId === nodeId
  );
  const copy = new YDoc(state!.data.data);
  await env.documents.updateDocument(
    nodeId,
    copy.update(richTextContentSchema, { type: 'rich_text', blocks: {} })!,
    BODY_FORM
  );
  expect((await env.body(nodeId))!.blocks).toEqual({});
  expect(original.getObject<RichTextContent>().blocks[line.id]).toBeDefined();
});

it('copies every column of a record, its cover and its pictures', async () => {
  const env = await setup();
  await env.insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {},
  });
  const record = generateId(IdType.Record);
  const cover = await env.addFile(record, 'cover.png');
  env.remoteFiles.set(cover, new Uint8Array([1, 2, 3]));
  const fields = {
    done: { type: 'boolean', value: true },
    count: { type: 'number', value: 24 },
    status: { type: 'string', value: 'option-1' },
    people: { type: 'string_array', value: ['member-1', 'member-2'] },
    note: { type: 'text', value: 'Second pass' },
  };
  await env.insert(record, {
    type: 'record',
    name: 'Shot 010',
    parentId: DATABASE,
    databaseId: DATABASE,
    coverFileId: cover,
    fields: { ...fields, files: { type: 'string_array', value: [cover] } },
    metadata: { 'notion.id': 'source-row' },
  });

  const { nodeId } = await env.duplicate(record, IdType.Record);

  const { attributes } = await env.node(nodeId);
  const newCover = attributes.coverFileId;
  expect(newCover).toBeTruthy();
  expect(newCover).not.toBe(cover);
  expect(attributes).toEqual({
    type: 'record',
    name: 'Shot 010 (copy)',
    parentId: DATABASE,
    databaseId: DATABASE,
    coverFileId: newCover,
    fields: { ...fields, files: { type: 'string_array', value: [newCover] } },
  });
  expect((await env.node(newCover)).attributes.parentId).toBe(nodeId);
  // There was no body to copy, so the copy has none either.
  expect(await env.body(nodeId)).toBeNull();
});

const addRecords = async (
  env: Awaited<ReturnType<typeof setup>>,
  total: number
) => {
  await env.insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {},
  });
  const ids: string[] = [];
  for (let index = 0; index < total; index++) {
    const id = generateId(IdType.Record);
    await env.insert(id, {
      type: 'record',
      name: `Shot ${index}`,
      parentId: DATABASE,
      databaseId: DATABASE,
      fields: {},
    });
    ids.push(id);
  }
  return ids;
};
const snapshotsRead = (env: Awaited<ReturnType<typeof setup>>) =>
  env.get.mock.calls.filter(([url]) => url.endsWith('/snapshot'));

it('reads ahead for many rows in a few requests', async () => {
  const env = await setup();
  const ids = await addRecords(env, 60);
  const written = content(block(ids[0]!, 'a0', { content: text('Take 3') }));
  env.saveBody(ids[0]!, written);

  await expect(env.duplicates.prepare(ids)).resolves.toBe(0);
  const asked = env.post.mock.calls.length;
  // Two for each 50 rows: their bodies, and what changed in the rows.
  expect(asked).toBe(4);

  const copies = [];
  for (const id of ids) copies.push(await env.duplicate(id, IdType.Record));
  expect(snapshotsRead(env)).toHaveLength(0);
  expect(env.post).toHaveBeenCalledTimes(asked);
  expect(
    ordered(await env.body(copies[0]!.nodeId)).map((item) => item.content)
  ).toEqual([text('Take 3')]);
  expect(await env.body(copies[1]!.nodeId)).toBeNull();
});

it('asks for each body by itself when they cannot be read together', async () => {
  const env = await setup();
  const [id] = await addRecords(env, 1);
  env.saveBody(id!, content(block(id!, 'a0', { content: text('Take 3') })));
  env.post.mockImplementation((url) => ({
    json: async () => {
      if (url.endsWith('/bodies/snapshots')) throw httpError(404);
      return { updates: [] };
    },
  }));
  await expect(env.duplicates.prepare([id!])).resolves.toBe(0);
  const { nodeId } = await env.duplicate(id!, IdType.Record);
  expect(snapshotsRead(env)).toHaveLength(1);
  expect(await env.body(nodeId)).not.toBeNull();
});

it('waits as long as the server says when it takes no more requests', async () => {
  const env = await setup();
  const [id] = await addRecords(env, 1);
  env.saveBody(id!, content(block(id!, 'a0', { content: text('Take 3') })));
  const answerPost = env.post.getMockImplementation()!;
  // The last request it takes is one for something else than the bodies.
  for (const taken of [0, 1]) {
    let asked = 0;
    env.post.mockImplementation((url, options) =>
      asked++ < taken
        ? answerPost(url, options)
        : {
            json: async () => {
              throw httpError(429, { 'retry-after': '7' });
            },
          }
    );
    await expect(env.duplicates.prepare([id!])).resolves.toBe(7000);
  }
  env.post.mockImplementation(answerPost);

  const answer = env.get.getMockImplementation()!;
  let refused = 0;
  env.get.mockImplementation((url) => {
    if (url.endsWith('/snapshot') && refused++ === 0)
      return {
        json: async () => {
          throw httpError(429, { 'retry-after': '1' });
        },
      } as never;
    return answer(url);
  });
  const { nodeId } = await env.duplicate(id!, IdType.Record);
  expect(refused).toBe(2);
  expect(await env.body(nodeId)).not.toBeNull();
});

it('gives an attachment bytes and an upload of its own', async () => {
  const env = await setup();
  const page = await addPage(env);
  const held = await env.addFile(page, 'held.png');
  const remote = await env.addFile(page, 'remote.png');
  const unused = await env.addFile(page, 'unused.png');
  const heldPath = `workspaces/${USER}/files/${held}.png`;
  env.bytes.set(heldPath, new Uint8Array([7, 8, 9]));
  await env.database
    .insertInto('local_files')
    .values({
      id: held,
      version: 'v1',
      path: heldPath,
      created_at: '',
      opened_at: '',
      download_status: 2,
      download_progress: 100,
      download_retries: 0,
    })
    .execute();
  env.remoteFiles.set(remote, new Uint8Array([1, 2, 3, 4]));
  env.saveBody(
    page,
    content(
      block(page, 'a0', { id: held, type: 'file', attrs: { imageWidth: 320 } }),
      block(page, 'a1', { id: remote, type: 'file' })
    )
  );

  const { nodeId, missingFiles } = await env.duplicate(page);
  expect(missingFiles).toEqual([]);

  const copied = ordered(await env.body(nodeId));
  expect(copied.map((item) => item.type)).toEqual(['file', 'file']);
  expect(copied[0]!.attrs).toEqual({ imageWidth: 320 });
  const ids = copied.map((item) => item.id);
  for (const id of ids) expect([held, remote, unused]).not.toContain(id);

  const uploads = await env.database
    .selectFrom('uploads')
    .select('file_id')
    .execute();
  expect(uploads.map((row) => row.file_id).sort()).toEqual([...ids].sort());
  expect(
    env.addJob.mock.calls.filter(([job]) => job.type === 'file.upload')
  ).toHaveLength(2);

  // Remove the original and everything it held on this device.
  for (const id of [held, remote, page])
    await env.database.deleteFrom('nodes').where('id', '=', id).execute();
  env.bytes.delete(heldPath);
  env.remoteFiles.clear();

  const expected = [new Uint8Array([7, 8, 9]), new Uint8Array([1, 2, 3, 4])];
  for (const [index, id] of ids.entries()) {
    const local = await env.database
      .selectFrom('local_files')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(local.download_status).toBe(2);
    expect(env.bytes.get(local.path)).toEqual(expected[index]);
    const { attributes } = await env.node(id);
    expect(attributes).toMatchObject({
      parentId: nodeId,
      status: FileStatus.Pending,
      size: expected[index]!.length,
    });
    // Neither says where the original came from or what its upload was.
    expect(attributes.metadata).toBeUndefined();
    expect(attributes.uploadSha256).toBeUndefined();
  }
});

it('says which attachments have no copy and marks their place', async () => {
  const env = await setup();
  const page = await addPage(env);
  const pending = await env.addFile(page, 'pending.png', FileStatus.Pending);
  const lost = await env.addFile(page, 'lost.png');
  const columns = block(page, 'a0', { type: 'columnList' });
  const column = block(columns.id, 'a0', { type: 'column' });
  env.saveBody(
    page,
    content(
      columns,
      column,
      block(column.id, 'a0', { id: pending, type: 'file' }),
      block(page, 'a1', { id: lost, type: 'file' })
    )
  );

  const { nodeId, missingFiles } = await env.duplicate(page);

  expect([...missingFiles].sort()).toEqual(['lost.png', 'pending.png']);
  const blocks = Object.values((await env.body(nodeId))!.blocks);
  const note = blocks.find(
    (item) => item.content?.[0]?.text === 'Attachment not copied: pending.png'
  )!;
  // The column still holds something, so the editor can open it.
  expect(blocks.find((item) => item.id === note.parentId)!.type).toBe('column');
  expect(blocks.some((item) => item.type === 'file')).toBe(false);
  expect(env.bytes.size).toBe(0);
  expect(
    await env.database.selectFrom('local_files').selectAll().execute()
  ).toEqual([]);
});

it.each([
  ['the connection drops', async () => {}],
  [
    'the device is full',
    async (env: Awaited<ReturnType<typeof setup>>) => {
      env.fs.writeStream.mockRejectedValue(new Error('QuotaExceededError'));
    },
  ],
])('leaves nothing behind when %s', async (_, prepare) => {
  const env = await setup();
  const page = await addPage(env);
  const good = await env.addFile(page, 'good.png');
  const bad = await env.addFile(page, 'bad.png');
  env.remoteFiles.set(good, new Uint8Array([1]));
  env.remoteFiles.set(bad, new Error('network'));
  env.saveBody(
    page,
    content(
      block(page, 'a0', { id: good, type: 'file' }),
      block(page, 'a1', { id: bad, type: 'file' })
    )
  );
  await prepare(env);
  const before = await env.count();
  const duplicateId = generateId(IdType.Page);

  await expect(env.duplicates.duplicate(page, duplicateId)).rejects.toThrow(
    /attachment/i
  );

  expect(await env.count()).toBe(before);
  expect(await env.queued()).toEqual([]);
  expect(env.bytes.size).toBe(0);
  expect(
    await env.database.selectFrom('local_files').selectAll().execute()
  ).toEqual([]);
});

it('copies nothing while the server cannot read an attachment', async () => {
  const env = await setup();
  const page = await addPage(env);
  const file = await env.addFile(page, 'still.png');
  env.saveBody(page, content(block(page, 'a0', { id: file, type: 'file' })));
  env.remoteFiles.set(file, httpError(503));
  const before = await env.count();

  // Leaving it out, as for a file that is gone, would lose it in the copy.
  await expect(
    env.duplicates.duplicate(page, generateId(IdType.Page))
  ).rejects.toThrow(/try again later/);
  expect(await env.count()).toBe(before);
  expect(env.bytes.size).toBe(0);
});

it('copies nothing while a file shown from elsewhere cannot be asked for', async () => {
  const env = await setup();
  const page = await addPage(env);
  const file = generateId(IdType.File);
  env.saveBody(page, content(block(page, 'a0', { id: file, type: 'file' })));
  const fetch = vi.fn(async (by: string, _id: string) =>
    by === 'id' ? 'failed' : 'ready'
  );
  Object.assign(env.workspace, { fileAhead: { fetch } });
  const before = await env.count();

  await expect(
    env.duplicates.duplicate(page, generateId(IdType.Page))
  ).rejects.toThrow(/not on this device/);
  expect(fetch).toHaveBeenCalledWith('id', file);
  expect(await env.count()).toBe(before);
});

it('writes all of the copy or none of it', async () => {
  const env = await setup();
  const page = await addPage(env);
  const file = await env.addFile(page, 'still.png');
  env.remoteFiles.set(file, new Uint8Array([1]));
  env.saveBody(page, content(block(page, 'a0', { id: file, type: 'file' })));
  const before = await env.count();
  vi.spyOn(env.documents, 'writeNewDocument').mockRejectedValueOnce(
    new Error('disk')
  );
  const duplicateId = generateId(IdType.Page);

  await expect(env.duplicates.duplicate(page, duplicateId)).rejects.toThrow();
  expect(await env.count()).toBe(before);
  expect(await env.queued()).toEqual([]);
  expect(env.bytes.size).toBe(0);

  // Trying again with the same id works.
  await expect(
    env.duplicates.duplicate(page, duplicateId)
  ).resolves.toMatchObject({ status: 'done', nodeId: duplicateId });
});

it('shows an embedded database again and leaves it with the original', async () => {
  const env = await setup();
  const page = await addPage(env);
  const inline = generateId(IdType.Database);
  const linkedOnly = generateId(IdType.Database);
  for (const id of [inline, linkedOnly])
    await env.insert(id, {
      type: 'database',
      name: 'Tasks',
      parentId: page,
      fields: {},
    });
  env.saveBody(
    page,
    content(
      block(page, 'a0', {
        id: inline,
        type: 'database',
        attrs: { inline: true },
      }),
      block(page, 'a1', {
        type: 'database',
        attrs: {
          inline: true,
          sourceDatabaseId: DATABASE,
          sourceViewId: 'view-1',
        },
      }),
      block(page, 'a2', { id: linkedOnly, type: 'database' })
    )
  );

  const report = await env.duplicate(page);
  expect(report).toMatchObject({
    sharesDatabases: true,
    databasesInSource: true,
    skippedChildren: 0,
  });

  const [first, second, third] = ordered(await env.body(report.nodeId));
  expect(first!.id).not.toBe(inline);
  expect(first!.attrs).toEqual({ inline: true, sourceDatabaseId: inline });
  expect(second!.attrs).toEqual({
    inline: true,
    sourceDatabaseId: DATABASE,
    sourceViewId: 'view-1',
  });
  // A plain link opens the database whose id it carries.
  expect(third!.id).toBe(linkedOnly);
  for (const id of [inline, linkedOnly])
    expect((await env.node(id)).attributes.parentId).toBe(page);
  // Only the page itself was created.
  expect(
    (await env.queued()).filter((row) => row.type === 'node.create')
  ).toHaveLength(1);
});

it('does not warn about a database that lives elsewhere', async () => {
  const env = await setup();
  await env.insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {},
  });
  const page = await addPage(env);
  env.saveBody(
    page,
    content(
      block(page, 'a0', {
        type: 'database',
        attrs: { inline: true, sourceDatabaseId: DATABASE },
      })
    )
  );
  expect(await env.duplicate(page)).toMatchObject({
    sharesDatabases: true,
    databasesInSource: false,
  });
});

const link = (href: string) => ({
  type: 'text',
  text: 'link',
  marks: [{ type: 'link', attrs: { href } }],
});
const addFolder = async (
  env: Awaited<ReturnType<typeof setup>>,
  parentId: string
) => {
  const id = generateId(IdType.Folder);
  await env.insert(id, { type: 'folder', name: 'References', parentId });
  return id;
};

it('copies the pages and folders under a page with it', async () => {
  const env = await setup();
  const page = await addPage(env);
  const child = await addPage(env, { parentId: page, name: 'Subpage' });
  const folder = await addFolder(env, child);
  const still = await env.addFile(folder, 'still.png');
  env.remoteFiles.set(still, new Uint8Array([1, 2]));
  const grandchild = await addPage(env, { parentId: folder, name: 'Deep' });
  const target = block(page, 'a0', { content: text('Target') });
  const inChild = block(child, 'a0', { content: text('In the subpage') });
  const url = (id: string) => `https://app.example/${WORKSPACE}/${id}`;
  env.saveBody(
    page,
    content(
      target,
      block(page, 'a1', { id: child, type: 'page' }),
      block(page, 'a2', {
        content: [
          link(`${url(page)}#block=${target.id}`),
          link(`${url(child)}#block=${inChild.id}`),
          link(url(grandchild)),
          link(url(DATABASE)),
        ],
      })
    )
  );
  env.saveBody(
    child,
    content(inChild, block(child, 'a1', { content: [link(url(page))] }))
  );

  const report = await env.duplicate(page);
  expect(report).toMatchObject({
    copiedChildren: 3,
    skippedChildren: 0,
    childrenUnknown: false,
    missingFiles: [],
  });

  const under = async (id: string) => {
    const rows = await env.database
      .selectFrom('nodes')
      .select('id')
      .where('parent_id', '=', id)
      .execute();
    return Promise.all(rows.map((row) => env.node(row.id)));
  };
  // Only the page that was asked for says that it is a copy.
  const [newChild] = await under(report.nodeId);
  expect(newChild!.attributes).toEqual({
    type: 'page',
    name: 'Subpage',
    avatar: 'icon-1',
    parentId: report.nodeId,
  });
  const [newFolder] = await under(newChild!.id);
  expect(newFolder!.attributes.name).toBe('References');
  const inFolder = await under(newFolder!.id);
  const newGrandchild = inFolder.find(
    (node) => node.attributes.name === 'Deep'
  )!;
  const newStill = inFolder.find((node) => node.type === 'file')!;
  expect(newStill.id).not.toBe(still);
  expect(env.bytes.size).toBe(1);

  // Links among the copied pages lead to the copies.
  const [first, reference, links] = ordered(await env.body(report.nodeId));
  const childBlocks = ordered(await env.body(newChild!.id));
  expect(reference).toMatchObject({ id: newChild!.id, type: 'page' });
  const hrefs = (item: Block) =>
    item.content!.map((leaf) => leaf.marks![0]!.attrs!.href);
  expect(hrefs(links!)).toEqual([
    `${url(report.nodeId)}#block=${first!.id}`,
    `${url(newChild!.id)}#block=${childBlocks[0]!.id}`,
    url(newGrandchild.id),
    url(DATABASE),
  ]);
  expect(hrefs(childBlocks[1]!)).toEqual([url(report.nodeId)]);

  // The server is told of a parent before what is in it.
  const queue = await env.queued();
  const created = queue
    .filter((row) => row.type === 'node.create')
    .map((row) => row.data.nodeId);
  expect(created).toEqual([
    report.nodeId,
    newChild!.id,
    newFolder!.id,
    newGrandchild.id,
    newStill.id,
  ]);
  expect(queue.slice(created.length).map((row) => row.type)).toEqual([
    'document.update',
    'document.update',
  ]);
});

it('copies the page alone when a page under it cannot be read', async () => {
  const env = await setup();
  const page = await addPage(env);
  const file = await env.addFile(page, 'still.png');
  env.remoteFiles.set(file, new Uint8Array([1]));
  const child = await addPage(env, { parentId: page, name: 'Subpage' });
  env.saveBody(
    page,
    content(
      block(page, 'a0', { id: file, type: 'file' }),
      block(page, 'a1', { id: child, type: 'page' })
    )
  );
  const answer = env.get.getMockImplementation()!;
  env.get.mockImplementation((url) =>
    url.includes(child)
      ? { json: () => Promise.reject(httpError(500)) as never }
      : answer(url)
  );
  const before = await env.count();

  const report = await env.duplicate(page);
  expect(report).toMatchObject({ copiedChildren: 0, skippedChildren: 1 });
  // The page and its file, and nothing left over from the first attempt.
  expect(await env.count()).toBe(before + 2);
  expect(env.bytes.size).toBe(1);
  // The link in the copy leads to the original subpage.
  expect(ordered(await env.body(report.nodeId))[1]!.id).toBe(child);
});

it('leaves subpages out while the workspace is still arriving', async () => {
  const env = await setup();
  const page = await addPage(env);
  await addPage(env, { parentId: page, name: 'Subpage' });
  env.synced.all = false;
  expect(await env.duplicate(page)).toMatchObject({
    copiedChildren: 0,
    skippedChildren: 1,
    childrenUnknown: true,
  });
});

it('says so when the archived pages under a page cannot be asked for', async () => {
  const env = await setup();
  const page = await addPage(env);
  Object.assign(env.workspace, { archives: { open: async () => 'failed' } });
  const report = await env.duplicates.duplicate(page, generateId(IdType.Page));
  expect(report).toMatchObject({ copiedChildren: 0, childrenUnknown: true });
});

it('leaves subpages out when there are too many to copy in one piece', async () => {
  const env = await setup();
  const page = await addPage(env);
  for (let index = 0; index < 201; index++)
    await addPage(env, { parentId: page, name: `Subpage ${index}` });
  const before = await env.count();
  expect(await env.duplicate(page)).toMatchObject({
    copiedChildren: 0,
    skippedChildren: 201,
  });
  expect(await env.count()).toBe(before + 1);
});

it('copies a page into the page it is pasted in, itself included', async () => {
  const env = await setup();
  const page = await addPage(env);
  const other = await addPage(env, { name: 'Other' });
  await addPage(env, { parentId: page, name: 'Subpage' });

  const id = generateId(IdType.Page);
  await env.duplicates.duplicate(page, id, other);
  // Nothing else is called that here, so the name stays as it is.
  expect((await env.node(id)).attributes).toMatchObject({
    name: 'Shot list',
    parentId: other,
  });

  const inside = await env.duplicates.duplicate(
    page,
    generateId(IdType.Page),
    page
  );
  expect(inside).toMatchObject({ status: 'done', copiedChildren: 1 });
});

it('checks the place a paste names', async () => {
  const env = await setup();
  const readOnly = generateId(IdType.Space);
  await env.insert(
    readOnly,
    { type: 'space', name: 'Archive', collaborators: { [USER]: 'viewer' } },
    readOnly
  );
  const page = await addPage(env);
  const locked = generateId(IdType.Page);
  await env.insert(
    locked,
    { type: 'page', name: 'Locked', parentId: readOnly },
    readOnly
  );
  await env.insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {},
  });
  const before = await env.count();
  const into = (source: string, parentId: string) =>
    env.duplicates.duplicate(source, generateId(IdType.Page), parentId);

  await expect(into(page, readOnly)).rejects.toThrow('permission');
  await expect(into(page, locked)).rejects.toThrow('permission');
  await expect(into(page, DATABASE)).rejects.toThrow('cannot be made here');
  await expect(into(page, generateId(IdType.Page))).rejects.toThrow(
    'cannot be made here'
  );
  expect(await env.count()).toBe(before);
  // Reading is enough for the source.
  await expect(into(locked, SPACE)).resolves.toMatchObject({ status: 'done' });
});

it('fits a record to the columns of another database', async () => {
  const env = await setup();
  const option = (id: string, name: string) => ({
    [id]: { id, name, color: 'green', index: 'a0' },
  });
  const field = (id: string, type: string, name: string, extra = {}) => ({
    [id]: { id, type, name, index: 'a0', ...extra },
  });
  const other = generateId(IdType.Database);
  await env.insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {
      ...field('memo', 'text', 'Memo'),
      ...field('frames', 'number', 'Frames'),
      ...field('stage', 'select', 'Stage', {
        options: { ...option('s1', 'Ready') },
      }),
      ...field('tags', 'multi_select', 'Tags', {
        options: { ...option('t1', 'Day'), ...option('t2', 'Night') },
      }),
      ...field('links', 'relation', 'Links', { databaseId: 'db-a' }),
      ...field('empty', 'text', 'Empty'),
    },
  });
  await env.insert(other, {
    type: 'database',
    name: 'Archive',
    parentId: SPACE,
    fields: {
      ...field('memo2', 'text', 'Memo'),
      ...field('frames2', 'text', 'Frames'),
      ...field('stage2', 'select', 'Stage', {
        options: { ...option('x1', 'Ready') },
      }),
      ...field('tags2', 'multi_select', 'Tags', {
        options: { ...option('y1', 'Night') },
      }),
      ...field('links2', 'relation', 'Links', { databaseId: 'db-b' }),
    },
  });
  const record = generateId(IdType.Record);
  await env.insert(record, {
    type: 'record',
    name: 'Shot 010',
    parentId: DATABASE,
    databaseId: DATABASE,
    fields: {
      memo: { type: 'text', value: 'Second pass' },
      frames: { type: 'number', value: 24 },
      stage: { type: 'string', value: 's1' },
      tags: { type: 'string_array', value: ['t1', 't2'] },
      links: { type: 'string_array', value: ['record-1'] },
      empty: { type: 'text', value: '' },
    },
  });

  const id = generateId(IdType.Record);
  const output = await env.duplicates.duplicate(record, id, other);
  expect(output).toMatchObject({
    skippedFields: ['Frames', 'Tags', 'Links'],
  });
  expect((await env.node(id)).attributes).toMatchObject({
    name: 'Shot 010',
    parentId: other,
    databaseId: other,
    fields: {
      memo2: { type: 'text', value: 'Second pass' },
      stage2: { type: 'string', value: 'x1' },
      tags2: { type: 'string_array', value: ['y1'] },
    },
  });
  await expect(
    env.duplicates.duplicate(record, generateId(IdType.Record), SPACE)
  ).rejects.toThrow('cannot be made here');
});

it.each(['viewer', 'collaborator'] as const)(
  'refuses a %s before reading or writing anything',
  async (role) => {
    const env = await setup(role);
    const page = await addPage(env);
    await expect(
      env.duplicates.duplicate(page, generateId(IdType.Page))
    ).rejects.toThrow('You do not have permission to create a page here.');
    expect(env.get).not.toHaveBeenCalled();
    expect(await env.queued()).toEqual([]);
  }
);

it('refuses a published copy and a page it cannot see', async () => {
  const env = await setup();
  const published = await addPage(env, { publicationId: 'review-1' });
  await expect(
    env.duplicates.duplicate(published, generateId(IdType.Page))
  ).rejects.toThrow('cannot be duplicated');
  await expect(
    env.duplicates.duplicate(generateId(IdType.Page), generateId(IdType.Page))
  ).rejects.toThrow('unavailable');
});

it('adds edits that have not been sent yet to what the server holds', async () => {
  const env = await setup();
  const page = await addPage(env);
  const line = block(page, 'a0', { content: text('On the server') });
  env.saveBody(page, content(line));
  await env.holdBody(page, '3');
  // This device added a line that is still to be sent, and so did someone else
  // whose line has not reached this device.
  const edit = (base: string, index: string, value: string) => {
    const doc = new YDoc(base);
    const { blocks } = doc.getObject<RichTextContent>();
    const update = doc.update(
      richTextContentSchema,
      content(
        ...Object.values(blocks),
        block(page, index, { content: text(value) })
      )
    )!;
    return { doc, update };
  };
  const base = env.bodies.get(page)!.state;
  await env.documents.updateDocument(
    page,
    edit(base, 'a2', 'Not sent yet').update,
    BODY_FORM
  );
  env.bodies.set(page, {
    revision: '4',
    state: encodeState(edit(base, 'a1', 'From someone else').doc.getState()),
  });

  const { nodeId } = await env.duplicate(page);
  expect(
    ordered(await env.body(nodeId)).map((item) => item.content![0]!.text)
  ).toEqual(['On the server', 'From someone else', 'Not sent yet']);
});

it('does not pass an unread or outdated body off as the whole page', async () => {
  const env = await setup();
  const page = await addPage(env);
  const copy = () => env.duplicates.duplicate(page, generateId(IdType.Page));
  const before = await env.count();

  env.server.isAvailable = false;
  await expect(copy()).rejects.toThrow('not on this device');

  // The server has moved on and does not hand out the body.
  env.server.isAvailable = true;
  env.saveBody(page, content(block(page, 'a0', { content: text('Old') })));
  await env.holdBody(page, '2');
  const answer = env.get.getMockImplementation()!;
  env.get.mockImplementation((url) =>
    url.endsWith('/snapshot')
      ? { json: () => Promise.reject(httpError(413)) as never }
      : answer(url)
  );
  await expect(copy()).rejects.toThrow('Open the page');
  expect(await env.count()).toBe(before);

  // An open page that has read up to the current revision will do.
  await env.database
    .updateTable('document_states')
    .set({ revision: '3' })
    .execute();
  await expect(copy()).resolves.toMatchObject({ status: 'done' });

  // So will a kept body while there is no connection.
  env.server.isAvailable = false;
  await expect(copy()).resolves.toMatchObject({ status: 'done' });
});

it('makes one copy however often it is asked for', async () => {
  const env = await setup();
  const page = await addPage(env);
  const file = await env.addFile(page, 'long.png');
  env.saveBody(page, content(block(page, 'a0', { id: file, type: 'file' })));
  let arrive = (_: Response) => {};
  const answer = env.get.getMockImplementation()!;
  env.get.mockImplementation((url) =>
    url.includes('/files/')
      ? new Promise<Response>((resolve) => (arrive = resolve))
      : answer(url)
  );
  const before = await env.count();
  const [first, second] = [generateId(IdType.Page), generateId(IdType.Page)];

  // A tab does not wait for a long download, it asks again.
  expect(await env.duplicates.duplicate(page, first, undefined, 20)).toEqual({
    status: 'running',
  });
  const waiting = env.duplicates.duplicate(page, first);
  const other = env.duplicates.duplicate(page, second);
  arrive(new Response(new Uint8Array([1])));

  expect(await waiting).toMatchObject({ status: 'done', nodeId: first });
  expect(await other).toMatchObject({ status: 'done', nodeId: first });
  expect(await env.count()).toBe(before + 2);

  // Another tab took over the work and is asked about a finished copy.
  const successor = new NodeDuplicateService(
    env.workspace as unknown as WorkspaceService
  );
  expect(await successor.duplicate(page, first)).toMatchObject({
    status: 'done',
    nodeId: first,
  });
  expect(await env.count()).toBe(before + 2);
});

it('copies a body of several thousand blocks', async () => {
  const env = await setup();
  const page = await addPage(env);
  const blocks = Array.from({ length: 4000 }, (_, index) =>
    block(page, `a${String(index).padStart(5, '0')}`, {
      content: text(`Line ${index}`),
    })
  );
  env.saveBody(page, content(...blocks));

  const { nodeId } = await env.duplicate(page);
  expect(
    ordered(await env.body(nodeId)).map((item) => item.content![0]!.text)
  ).toEqual(blocks.map((item) => item.content![0]!.text));
}, 60_000);

it('sends large bodies in requests the server accepts', async () => {
  const env = await setup();
  const mutations = new MutationService(
    env.workspace as unknown as WorkspaceService
  );
  await env.database
    .insertInto('mutations')
    .values(
      [4 * 1024 * 1024, 4 * 1024 * 1024, 1, 5 * 1024 * 1024].map(
        (size, index) => ({
          id: `0${index}`,
          type: 'document.update' as const,
          data: JSON.stringify({
            documentId: `document-${index}`,
            updateId: `update-${index}`,
            data: 'x'.repeat(size),
            createdAt: '',
          }),
          created_at: '',
          retries: 0,
        })
      )
    )
    .execute();
  const requests: string[][] = [];
  env.post.mockImplementation(((
    _url: string,
    { json }: { json: { mutations: Mutation[] } }
  ) => {
    requests.push(json.mutations.map(({ id }) => id));
    if (requests.length === 2)
      return {
        json: async () => {
          throw Error('lost second batch');
        },
      };
    const results = json.mutations.map(({ id }) => ({ id, status: 200 }));
    return { json: async () => ({ results }) };
  }) as never);

  expect(await mutations.sync()).toBe(false);
  expect(await mutations.sync()).toBe(true);
  expect(requests).toEqual([
    ['00', '01'],
    ['02', '03'],
    ['02', '03'],
  ]);
});

it.each(['revoke', 'delete', 'rename'])(
  'rejects a stale copy after %s while fetching a file',
  async (change) => {
    const env = await setup();
    const page = await addPage(env);
    const file = await env.addFile(page, 'long.png');
    env.saveBody(page, content(block(page, 'a0', { id: file, type: 'file' })));
    const answer = env.get.getMockImplementation()!;
    env.get.mockImplementation((url) =>
      url.includes('/files/')
        ? (async () => {
            if (change === 'delete')
              await env.database
                .deleteFrom('nodes')
                .where('id', '=', page)
                .execute();
            else if (change === 'revoke')
              await env.database
                .updateTable('nodes')
                .set({
                  attributes: JSON.stringify({
                    type: 'space',
                    name: 'Studio',
                    collaborators: { [USER]: 'viewer' },
                  }),
                })
                .where('id', '=', SPACE)
                .execute();
            else
              await env.database
                .updateTable('nodes')
                .set({ local_revision: '11' })
                .where('id', '=', page)
                .execute();
            return new Response(new Uint8Array([1]));
          })()
        : answer(url)
    );
    await expect(env.duplicate(page)).rejects.toThrow();
    expect(
      await env.database.selectFrom('local_files').selectAll().execute()
    ).toEqual([]);
    expect(
      await env.database.selectFrom('mutations').selectAll().execute()
    ).toEqual([]);
  }
);

it('reports a record cover missing before initial sync completes', async () => {
  const env = await setup();
  await env.insert(DATABASE, {
    type: 'database',
    name: 'Shots',
    parentId: SPACE,
    fields: {},
  });
  const id = generateId(IdType.Record);
  await env.insert(id, {
    type: 'record',
    name: 'Shot',
    parentId: DATABASE,
    databaseId: DATABASE,
    fields: {},
    coverFileId: generateId(IdType.File),
  });
  expect((await env.duplicate(id, IdType.Record)).missingFiles).toEqual([
    'Unavailable file',
  ]);
});
it.each([true, false])(
  'rejects a file outside the readable tree before opening bytes (cached %s)',
  async (cached) => {
    const env = await setup();
    const page = await addPage(env);
    const other = await addPage(env);
    const file = await env.addFile(other, 'private.png');
    env.workspace.canReadCachedNode = async (id?: string) => id !== other;
    if (cached) {
      const path = `workspaces/${USER}/files/${file}.png`;
      env.bytes.set(path, new Uint8Array([7]));
      await env.database
        .insertInto('local_files')
        .values({
          id: file,
          version: 'v1',
          path,
          created_at: '',
          opened_at: '',
          download_status: 2,
          download_progress: 100,
          download_retries: 0,
        })
        .execute();
    } else env.remoteFiles.set(file, new Uint8Array([7]));
    env.saveBody(page, content(block(page, 'a0', { id: file, type: 'file' })));
    await expect(env.duplicate(page)).rejects.toThrow();
    expect(env.get.mock.calls.some(([url]) => url.includes('/files/'))).toBe(
      false
    );
    expect(await env.queued()).toEqual([]);
  }
);
