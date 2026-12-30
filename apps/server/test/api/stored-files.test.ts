import { Readable } from 'node:stream';

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { FileStatus, generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { UpdateUpload } from '@colanode/server/data/schema';
import { storageConfigSchema } from '@colanode/server/lib/config/storage';
import { updateNode } from '@colanode/server/lib/nodes';
import { fileStorages, storage } from '@colanode/server/lib/storage';
import { countUnreadableFiles } from '@colanode/server/lib/storage/stored-files';
import { cleanUpload } from '@colanode/server/lib/storage/upload-cleanup';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createFileNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(async () => {
  await app.ready();
});
afterEach(() => {
  vi.restoreAllMocks();
  fileStorages.delete('elsewhere');
});
afterAll(async () => {
  await app.close();
});

/** A file in the primary storage, and how a member and an Agent key read it. */
const setup = async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const headers = buildAuthHeader(
    (await createDevice({ accountId: account.id })).token
  );
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
  });
  const fileId = await createFileNode({
    workspaceId: workspace.id,
    userId: user.id,
    parentId: rootId,
    rootId,
    size: 4,
    name: 'note.txt',
    extension: '.txt',
  });
  const version = generateId(IdType.Version);
  expect(
    await updateNode({
      nodeId: fileId,
      userId: user.id,
      workspaceId: workspace.id,
      updater: (attributes) => {
        if (attributes.type !== 'file') throw new Error('Not a file');
        attributes.status = FileStatus.Ready;
        attributes.version = version;
        return attributes;
      },
    })
  ).toBe(true);
  const path = `files/${workspace.id}/${fileId}_${version}.txt`;
  await storage.upload(path, Buffer.from('text'), 'text/plain');
  const upload = await database
    .insertInto('uploads')
    .values({
      file_id: fileId,
      upload_id: generateId(IdType.Upload),
      workspace_id: workspace.id,
      root_id: rootId,
      mime_type: 'text/plain',
      size: 4,
      path,
      version_id: version,
      created_at: new Date(),
      created_by: user.id,
      uploaded_at: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  const key = await app.inject({
    method: 'POST',
    url: '/client/v1/accounts/agent-keys',
    headers,
    payload: {
      workspaceId: workspace.id,
      name: 'test',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      scopes: { [rootId]: 'read' },
      allowWorkspaceCreation: false,
      allowSpaceCreation: false,
    },
  });
  expect(key.statusCode).toBe(201);
  return {
    upload,
    read: () =>
      Promise.all([
        app.inject({
          url: `/client/v1/workspaces/${workspace.id}/files/${fileId}`,
          headers,
        }),
        app.inject({
          url: `/agent/v1/workspaces/${workspace.id}/files/${fileId}`,
          headers: buildAuthHeader(key.json().token),
        }),
      ]),
    change: (values: UpdateUpload) =>
      database
        .updateTable('uploads')
        .set(values)
        .where('file_id', '=', fileId)
        .returningAll()
        .executeTakeFirstOrThrow(),
  };
};

it('keeps a file in the primary storage unless its row says otherwise', async () => {
  const { upload, read } = await setup();
  expect(upload).toMatchObject({
    storage_id: 'primary',
    object_key: null,
    encryption_format: null,
    encryption_key_id: null,
    encrypted_file_key: null,
    stored_size: null,
  });
  for (const response of await read()) {
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('text');
  }
});

it('reads a file from the storage and the key in its row', async () => {
  const { read, change } = await setup();
  const download = vi.fn(async (_: string) => ({
    stream: Readable.from(['else']),
  }));
  fileStorages.set('elsewhere', { download });
  const primary = vi.spyOn(storage, 'download');
  const { path } = await change({ storage_id: 'elsewhere' });
  for (const response of await read()) expect(response.body).toBe('else');
  await change({ object_key: 'abc' });
  for (const response of await read()) expect(response.body).toBe('else');
  expect(download.mock.calls).toEqual([[path], [path], ['abc'], ['abc']]);
  expect(primary).not.toHaveBeenCalled();
});

it.each<[string, UpdateUpload]>([
  ['is in a storage without a configuration', { storage_id: 'removed' }],
  ['has an unknown encryption', { encryption_format: 'future-1' }],
])('hands out nothing when a file %s, and counts it', async (_, values) => {
  const { read, change } = await setup();
  const { storage_id, encryption_format } = await change(values);
  const primary = vi.spyOn(storage, 'download');
  for (const response of await read()) {
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.body).not.toContain('text');
  }
  expect(primary).not.toHaveBeenCalled();
  const counted = {
    storageId: storage_id,
    encryptionFormat: encryption_format,
    files: 1,
  };
  expect(await countUnreadableFiles()).toContainEqual(counted);
  await change({ storage_id: 'primary', encryption_format: null });
  expect(await countUnreadableFiles()).not.toContainEqual(counted);
});

it('never deletes from another storage itself, but lists what is there', async () => {
  const removed = vi.spyOn(storage, 'delete');
  const elsewhere = await setup();
  await elsewhere.change({ storage_id: 'elsewhere', object_key: 'a/key' });
  await cleanUpload(elsewhere.upload);
  expect(removed).not.toHaveBeenCalled();

  const here = await setup();
  await cleanUpload(here.upload);
  expect(removed.mock.calls).toEqual([[here.upload.path]]);

  const ids = [elsewhere.upload.file_id, here.upload.file_id];
  expect(
    await database
      .selectFrom('uploads')
      .select('file_id')
      .where('file_id', 'in', ids)
      .execute()
  ).toEqual([]);
  expect(
    await database
      .selectFrom('storage_deletions')
      .select(['storage_id', 'object_key', 'file_id', 'reason'])
      .where('file_id', 'in', ids)
      .execute()
  ).toEqual([
    {
      storage_id: 'elsewhere',
      object_key: 'a/key',
      file_id: elsewhere.upload.file_id,
      reason: 'file_deleted',
    },
  ]);
});

it('has no further storages unless they are configured, each with its own id', () => {
  const parse = (...ids: string[]) =>
    storageConfigSchema.safeParse({
      external: ids.map((id) => ({
        id,
        provider: { type: 'file', directory: './elsewhere' },
      })),
    });
  expect(storageConfigSchema.parse(undefined).external).toEqual([]);
  expect(parse('one', 'two').success).toBe(true);
  expect(parse('one', 'one').success).toBe(false);
  expect(parse('primary').success).toBe(false);
  expect(parse('No spaces').success).toBe(false);
});
