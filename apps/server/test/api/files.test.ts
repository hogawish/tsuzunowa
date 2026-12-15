import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ApiErrorCode, FileStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { config } from '@colanode/server/lib/config';
import { workspaceConfigSchema } from '@colanode/server/lib/config/workspace';
import { updateNode } from '@colanode/server/lib/nodes';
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

    const createResponse = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/files/${fileId}/tus`,
      headers: {
        ...buildAuthHeader(token),
        'Tus-Resumable': '1.0.0',
        'Upload-Length': payload.length.toString(),
      },
    });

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
