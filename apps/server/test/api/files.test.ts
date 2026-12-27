import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiErrorCode, FileStatus, generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { config } from '@colanode/server/lib/config';
import { workspaceConfigSchema } from '@colanode/server/lib/config/workspace';
import { updateNode } from '@colanode/server/lib/nodes';
import { setDiskLow } from '@colanode/server/lib/storage/external/room';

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

afterAll(async () => {
  await app.close();
});

const extractPath = (location?: string) => {
  if (!location) {
    throw new Error('Missing Location header');
  }

  try {
    const url = new URL(location);
    return url.pathname;
  } catch {
    return location;
  }
};

describe('file uploads', () => {
  it('rejects a team upload whose declared length differs from its file', async () => {
    const account = await createAccount();
    const workspace = await createWorkspace({ createdBy: account.id });
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    const { token } = await createDevice({ accountId: account.id });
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
      name: 'bounded.txt',
      extension: '.txt',
    });

    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/files/${fileId}/tus`,
      headers: {
        ...buildAuthHeader(token),
        'Tus-Resumable': '1.0.0',
        'Upload-Length': '8',
      },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().code).toBe(ApiErrorCode.FileSizeMismatch);
    expect(
      await database
        .selectFrom('uploads')
        .select('file_id')
        .where('file_id', '=', fileId)
        .executeTakeFirst()
    ).toBeUndefined();

    const started = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/files/${fileId}/tus`,
      headers: {
        ...buildAuthHeader(token),
        'Tus-Resumable': '1.0.0',
        'Upload-Length': '4',
      },
    });
    expect(started.statusCode).toBe(201);
    const uploadPath = extractPath(started.headers.location as string);
    await updateNode({
      nodeId: fileId,
      userId: user.id,
      workspaceId: workspace.id,
      updater: (attributes) =>
        attributes.type === 'file' ? { ...attributes, size: 2 } : null,
    });
    const completed = await app.inject({
      method: 'PATCH',
      url: uploadPath,
      headers: {
        ...buildAuthHeader(token),
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      payload: Buffer.from('data'),
    });
    expect(completed.statusCode).toBe(400);
    expect(
      await database
        .selectFrom('uploads')
        .select('file_id')
        .where('file_id', '=', fileId)
        .executeTakeFirst()
    ).toBeUndefined();
    const fileNode = await database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', fileId)
      .executeTakeFirstOrThrow();
    expect((fileNode.attributes as { status: number }).status).toBe(
      FileStatus.Pending
    );
  });

  it('marks file Ready and sets uploaded_at after TUS completion', async () => {
    const account = await createAccount({
      email: 'upload@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });

    const { token } = await createDevice({ accountId: account.id });

    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });

    const payload = Buffer.from('hello world');
    const fileId = await createFileNode({
      workspaceId: workspace.id,
      userId: user.id,
      parentId: rootId,
      rootId,
      size: payload.length,
      name: 'upload.txt',
      extension: '.txt',
    });

    const create = () =>
      app.inject({
        method: 'POST',
        url: `/client/v1/workspaces/${workspace.id}/files/${fileId}/tus`,
        headers: {
          ...buildAuthHeader(token),
          'Tus-Resumable': '1.0.0',
          'Upload-Length': payload.length.toString(),
        },
      });
    // While the disk is low, an upload is asked to wait and leaves no trace.
    setDiskLow(true);
    const waiting = await create();
    setDiskLow(false);
    expect(waiting.statusCode).toBe(429);
    expect(waiting.headers['retry-after']).toBe('60');
    expect(waiting.json().code).toBe(ApiErrorCode.ServerStorageLow);

    const createResponse = await create();
    expect([201, 204]).toContain(createResponse.statusCode);

    const location = createResponse.headers.location as string | undefined;
    const uploadPath = extractPath(location);

    const patchResponse = await app.inject({
      method: 'PATCH',
      url: uploadPath,
      headers: {
        ...buildAuthHeader(token),
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
        'Content-Length': payload.length.toString(),
      },
      payload,
    });

    expect([200, 204]).toContain(patchResponse.statusCode);

    const upload = await database
      .selectFrom('uploads')
      .selectAll()
      .where('file_id', '=', fileId)
      .executeTakeFirst();

    expect(upload?.uploaded_at).not.toBeNull();

    const node = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', fileId)
      .executeTakeFirst();

    expect(node).not.toBeNull();
    const attributes = node?.attributes as { status?: number } | null;
    expect(attributes?.status).toBe(FileStatus.Ready);
  });
});

describe('file storage paths', () => {
  const setup = async () => {
    const account = await createAccount();
    const workspace = await createWorkspace({ createdBy: account.id });
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    const { token } = await createDevice({ accountId: account.id });
    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });
    const createFile = async (
      size: number,
      parts: { version?: string; extension?: string }
    ) => {
      const fileId = await createFileNode({
        workspaceId: workspace.id,
        userId: user.id,
        parentId: rootId,
        rootId,
        size,
        extension: parts.extension,
      });
      const { version } = parts;
      if (version !== undefined)
        await updateNode({
          nodeId: fileId,
          userId: user.id,
          workspaceId: workspace.id,
          updater: (attributes) =>
            attributes.type === 'file' ? { ...attributes, version } : null,
        });
      return fileId;
    };
    const url = (fileId: string) =>
      `/client/v1/workspaces/${workspace.id}/files/${fileId}`;
    const start = (fileId: string, size: number) =>
      app.inject({
        method: 'POST',
        url: `${url(fileId)}/tus`,
        headers: {
          ...buildAuthHeader(token),
          'Tus-Resumable': '1.0.0',
          'Upload-Length': String(size),
        },
      });
    return {
      createFile,
      start,
      token,
      url,
      userId: user.id,
      workspaceId: workspace.id,
    };
  };

  it.each([
    { extension: '/name.txt' },
    { extension: '/../name.txt' },
    { extension: '\\name.txt' },
    { extension: '.t\u0001xt' },
    { version: '1/../2' },
    { version: '1\\2' },
  ])('refuses an upload whose attributes are not a name: %j', async (parts) => {
    const { createFile, start, token, url } = await setup();
    const fileId = await createFile(5, parts);

    const created = await start(fileId, 5);
    expect(created.statusCode).toBe(400);
    expect(created.json()).toMatchObject({
      code: ApiErrorCode.ValidationError,
    });

    const continued = await app.inject({
      method: 'PATCH',
      url: `${url(fileId)}/tus`,
      headers: {
        ...buildAuthHeader(token),
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      payload: Buffer.from('hello'),
    });
    expect(continued.statusCode).toBe(400);

    const upload = await database
      .selectFrom('uploads')
      .select('file_id')
      .where('file_id', '=', fileId)
      .executeTakeFirst();
    expect(upload).toBeUndefined();
  });

  it.each(['.txt', '', '.TXT', '.資料', '.tar.gz', '..', '.版 2', '.a:b'])(
    'stores and returns a file with the extension %j',
    async (extension) => {
      const { createFile, start, token, url, workspaceId } = await setup();
      const payload = Buffer.from(`content of ${extension}`);
      const fileId = await createFile(payload.length, { extension });

      expect((await start(fileId, payload.length)).statusCode).toBe(201);
      const patched = await app.inject({
        method: 'PATCH',
        url: `${url(fileId)}/tus`,
        headers: {
          ...buildAuthHeader(token),
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': '0',
          'Content-Type': 'application/offset+octet-stream',
        },
        payload,
      });
      expect([200, 204]).toContain(patched.statusCode);

      const upload = await database
        .selectFrom('uploads')
        .select('path')
        .where('file_id', '=', fileId)
        .executeTakeFirstOrThrow();
      expect(upload.path).toBe(`files/${workspaceId}/${fileId}_1${extension}`);

      const downloaded = await app.inject({
        method: 'GET',
        url: url(fileId),
        headers: buildAuthHeader(token),
      });
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.rawPayload).toEqual(payload);
    }
  );

  it('only reads stored files from the storage directory', async () => {
    const { createFile, token, url, userId, workspaceId } = await setup();
    const fileId = await createFile(5, {});
    const { provider } = config.storage;
    if (provider.type !== 'file') throw new Error('Expected file storage.');
    await mkdir(join(provider.directory, 'files'), { recursive: true });
    await writeFile(join(provider.directory, 'files', fileId), 'hello');
    await updateNode({
      nodeId: fileId,
      userId,
      workspaceId,
      updater: (attributes) =>
        attributes.type === 'file'
          ? { ...attributes, status: FileStatus.Ready }
          : null,
    });
    await database
      .insertInto('uploads')
      .values({
        file_id: fileId,
        upload_id: generateId(IdType.Upload),
        workspace_id: workspaceId,
        root_id: fileId,
        mime_type: 'text/plain',
        size: 5,
        path: `files/${workspaceId}/../${fileId}`,
        version_id: '1',
        created_at: new Date(),
        created_by: fileId,
        uploaded_at: new Date(),
      })
      .execute();

    const response = await app.inject({
      method: 'GET',
      url: url(fileId),
      headers: buildAuthHeader(token),
    });
    expect(response.statusCode).toBe(404);
  });
});

it('charges personal uploads once, resumes a reservation, and returns space after removal', async () => {
  const original = config.workspace;
  const policy = (maxFileSize: string, maxStorageBytes: string) => {
    config.workspace = workspaceConfigSchema.parse({
      personal: { maxPerAccount: 1, maxFileSize, maxStorageBytes },
    });
  };
  policy('9', '10');
  try {
    const account = await createAccount();
    const workspace = await createWorkspace({ createdBy: account.id });
    await sql`update workspaces set kind = 'personal' where id = ${workspace.id}`.execute(
      database
    );
    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });
    const { token } = await createDevice({ accountId: account.id });
    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });
    const putFile = (size: number) =>
      createFileNode({
        workspaceId: workspace.id,
        userId: user.id,
        parentId: rootId,
        rootId,
        size,
      });
    const base = `/client/v1/workspaces/${workspace.id}/files`;
    const tus = (id: string) => `${base}/${id}/tus`;
    const identity = buildAuthHeader(token);
    const headers = { ...identity, 'Tus-Resumable': '1.0.0' };
    const start = (id: string, size: number) =>
      app.inject({
        url: tus(id),
        method: 'POST',
        headers: { ...headers, 'Upload-Length': String(size) },
      });
    const write = (id: string, offset: number, bytes: string) =>
      app.inject({
        url: tus(id),
        method: 'PATCH',
        payload: Buffer.from(bytes),
        headers: {
          ...headers,
          'Upload-Offset': String(offset),
          'Content-Type': 'application/offset+octet-stream',
          'Content-Length': String(bytes.length),
        },
      });
    const head = (id: string) =>
      app.inject({ url: tus(id), method: 'HEAD', headers });
    const cancel = (id: string) =>
      app.inject({ url: tus(id), method: 'DELETE', headers });
    const mismatch = await putFile(2);
    const wrongLength = await start(mismatch, 3);
    expect(wrongLength.statusCode).toBe(400);
    expect(wrongLength.json().code).toBe(ApiErrorCode.FileSizeMismatch);
    const candidates = await Promise.all([putFile(8), putFile(8)]);
    const attempts = await Promise.all(candidates.map((id) => start(id, 8)));
    expect(attempts.map(({ statusCode }) => statusCode).sort()).toEqual([
      201, 413,
    ]);
    expect(
      attempts.find(({ statusCode }) => statusCode === 413)?.json().code
    ).toBe(ApiErrorCode.WorkspaceStorageLimitExceeded);
    const winner =
      candidates[attempts.findIndex(({ statusCode }) => statusCode === 201)]!;
    expect((await write(winner, 0, 'abcd')).statusCode).toBe(204);
    expect((await head(winner)).headers['upload-offset']).toBe('4');
    expect((await start(winner, 8)).statusCode).toBe(409);
    expect((await head(winner)).headers['upload-offset']).toBe('4');

    // A lower ceiling rejects new allocations, and honors existing ones.
    policy('6', '4');
    expect((await write(winner, 4, 'efgh')).statusCode).toBe(200);
    expect((await head(winner)).headers['upload-offset']).toBe('8');
    expect((await cancel(winner)).statusCode).toBe(403);
    const download = await app.inject({
      url: `${base}/${winner}`,
      headers: identity,
    });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe('abcdefgh');
    const large = await start(await putFile(7), 7);
    expect(large.statusCode).toBe(413);
    expect(large.json().code).toBe(ApiErrorCode.WorkspaceMaxFileSizeExceeded);
    const second = await putFile(4);
    expect((await start(second, 4)).json().code).toBe(
      ApiErrorCode.WorkspaceStorageLimitExceeded
    );

    await database.deleteFrom('nodes').where('id', '=', winner).execute();
    await nodeCleanHandler({
      type: 'node.clean',
      nodeId: winner,
      parentId: rootId,
      workspaceId: workspace.id,
      userId: user.id,
    });
    expect((await start(second, 4)).statusCode).toBe(201);
    expect((await write(second, 0, 'ab')).statusCode).toBe(204);
    expect((await cancel(second)).statusCode).toBe(204);
    expect((await head(second)).statusCode).toBe(404);
    const afterCancel = await putFile(4);
    expect((await start(afterCancel, 4)).statusCode).toBe(201);
    expect((await write(afterCancel, 0, 'test')).statusCode).toBe(200);
    const uploads = await database
      .selectFrom('uploads')
      .select('file_id')
      .where('workspace_id', '=', workspace.id)
      .execute();
    expect(uploads).toEqual([{ file_id: afterCancel }]);
    const empty = await putFile(0);
    const zero = await start(empty, 0);
    expect(zero.statusCode).toBe(201);
    expect(zero.headers.location).toBeTruthy();
    expect((await head(empty)).headers['upload-offset']).toBe('0');
  } finally {
    config.workspace = original;
  }
});

describe('file download guards', () => {
  it('rejects download when file is not ready or upload missing', async () => {
    const account = await createAccount({
      email: 'download@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });

    const { token } = await createDevice({ accountId: account.id });

    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });

    const fileId = await createFileNode({
      workspaceId: workspace.id,
      userId: user.id,
      parentId: rootId,
      rootId,
      size: 10,
    });

    const notReadyResponse = await app.inject({
      method: 'GET',
      url: `/client/v1/workspaces/${workspace.id}/files/${fileId}`,
      headers: buildAuthHeader(token),
    });

    expect(notReadyResponse.statusCode).toBe(400);
    expect(notReadyResponse.json()).toMatchObject({
      code: ApiErrorCode.FileNotReady,
    });

    const updated = await updateNode({
      nodeId: fileId,
      userId: user.id,
      workspaceId: workspace.id,
      updater(attributes) {
        if (attributes.type !== 'file') {
          throw new Error('Node is not a file');
        }
        attributes.status = FileStatus.Ready;
        return attributes;
      },
    });

    expect(updated).toBe(true);

    const missingUploadResponse = await app.inject({
      method: 'GET',
      url: `/client/v1/workspaces/${workspace.id}/files/${fileId}`,
      headers: buildAuthHeader(token),
    });

    expect(missingUploadResponse.statusCode).toBe(400);
    expect(missingUploadResponse.json()).toMatchObject({
      code: ApiErrorCode.FileUploadNotFound,
    });
  });
});
