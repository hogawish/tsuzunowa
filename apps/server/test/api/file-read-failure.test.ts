import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import { ApiErrorCode, FileStatus, generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { updateNode } from '@colanode/server/lib/nodes';
import { storage } from '@colanode/server/lib/storage';
import { isMissingFile } from '@colanode/server/lib/storage/read-failure';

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
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await app.close();
});

/** A stored file, and how a member and an Agent key read it. */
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
  await database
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
    .execute();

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
  const read = () =>
    Promise.all([
      app.inject({
        url: `/client/v1/workspaces/${workspace.id}/files/${fileId}`,
        headers,
      }),
      app.inject({
        url: `/agent/v1/workspaces/${workspace.id}/files/${fileId}`,
        headers: buildAuthHeader(key.json().token),
      }),
    ]);
  return { path, read };
};

it('says a stored file is gone only when the storage does not have it', async () => {
  const { path, read } = await setup();
  for (const response of await read()) {
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('text');
  }

  const outage = Object.assign(new Error('connect to 192.0.2.1 bucket-name'), {
    code: 'ECONNREFUSED',
  });
  vi.spyOn(storage, 'download').mockRejectedValue(outage);
  for (const response of await read()) {
    expect(response.statusCode).toBe(503);
    expect(response.json().code).toBe(ApiErrorCode.FileUnavailable);
    // Where the files are kept is nobody's business.
    expect(response.body).not.toMatch(/192|bucket/);
  }
  vi.restoreAllMocks();

  if (config.storage.provider.type !== 'file') throw new Error('Not on disk');
  await rm(join(config.storage.provider.directory, path));
  for (const response of await read()) expect(response.statusCode).toBe(404);
});

it('reads the file again once the storage is back', async () => {
  const { read } = await setup();
  vi.spyOn(storage, 'download')
    .mockRejectedValueOnce(new Error('timeout'))
    .mockRejectedValueOnce(new Error('timeout'));
  expect((await read()).map(({ statusCode }) => statusCode)).toEqual([
    503, 503,
  ]);
  vi.restoreAllMocks();
  expect((await read()).map(({ statusCode }) => statusCode)).toEqual([
    200, 200,
  ]);
});

it.each([
  ['a file missing on disk', { code: 'ENOENT' }, true],
  ['an S3 object', { name: 'NoSuchKey' }, true],
  ['an Azure blob', { statusCode: 404, code: 'BlobNotFound' }, true],
  ['a Google Cloud object', { code: 404 }, true],
  ['a wrong S3 bucket', { name: 'NoSuchBucket' }, false],
  [
    'a wrong Azure container',
    { statusCode: 404, code: 'ContainerNotFound' },
    false,
  ],
  ['a refused key', { name: 'AccessDenied' }, false],
  ['a failing disk', { code: 'EIO' }, false],
  ['no reason at all', undefined, false],
])('tells apart %s', (_, error, missing) => {
  expect(isMissingFile(error)).toBe(missing);
});
