import { createHash } from 'node:crypto';

import type { InjectOptions } from 'fastify';
import { afterAll, expect, it, vi } from 'vitest';

import {
  FileStatus,
  fileAttributesSchema,
  generateId,
  IdType,
  MutationStatus,
  type FileAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { workspaceConfigSchema } from '@colanode/server/lib/config/workspace';
import { fetchNodeUpdates, updateNode } from '@colanode/server/lib/nodes';
import { storage } from '@colanode/server/lib/storage';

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
afterAll(() => app.close());
const keyPath = '/client/v1/accounts/agent-keys';
const bytes = Buffer.from('attachment test');
const sha = (value: Buffer) => createHash('sha256').update(value).digest('hex');
let nextAddress = 81;
async function setup(personal = false) {
  const remoteAddress = `127.0.0.${nextAddress++}`;
  const inject = (options: InjectOptions) =>
    app.inject({ ...options, remoteAddress });
  const account = await createAccount();
  const ws = await createWorkspace({ createdBy: account.id });
  if (personal)
    await database
      .updateTable('workspaces')
      .set({ kind: 'personal' })
      .where('id', '=', ws.id)
      .execute();
  const user = await createUser({ workspaceId: ws.id, account, role: 'owner' });
  const client = buildAuthHeader(
    (await createDevice({ accountId: account.id })).token
  );
  const root = await createSpaceNode({ workspaceId: ws.id, userId: user.id });
  const hidden = await createSpaceNode({ workspaceId: ws.id, userId: user.id });
  const issue = async (scope: 'read' | 'write', space = root) => {
    const response = await inject({
      method: 'POST',
      url: keyPath,
      headers: client,
      payload: {
        workspaceId: ws.id,
        name: 'attachment test',
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        scopes: { [space]: scope },
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    return {
      id: response.json().id,
      headers: buildAuthHeader(response.json().token),
    };
  };
  const rw = await issue('write'),
    ro = await issue('read'),
    other = await issue('write', hidden);
  const base = '/agent/v1/workspaces/' + ws.id;
  const newNode = async (
    type: 'page' | 'database' | 'record',
    parent = root
  ) => {
    const result = await inject({
      method: 'POST',
      url: base + '/nodes/' + parent + '/children',
      headers: rw.headers,
      payload: { type, name: type },
    });
    expect(result.statusCode, result.body).toBe(201);
    return result.json().id as string;
  };
  const page = await newNode('page');
  const create = (
    headers: Record<string, string>,
    parent = page,
    size = bytes.length,
    name = 'attachment.png'
  ) =>
    inject({
      method: 'POST',
      url: base + '/nodes/' + parent + '/files',
      headers,
      payload: { name, size, mimeType: 'image/png' },
    });
  const file = async (size = bytes.length, parent = page) => {
    const response = await create(rw.headers, parent, size);
    expect(response.statusCode, response.body).toBe(201);
    return response.json().id as string;
  };
  type Method = 'POST' | 'PATCH' | 'HEAD' | 'DELETE';
  const tus = (
    headers: Record<string, string>,
    id: string,
    method: Method,
    extra: Record<string, string> = {},
    payload?: Buffer
  ) =>
    inject({
      method,
      url: base + '/files/' + id + '/tus',
      headers: { ...headers, 'Tus-Resumable': '1.0.0', ...extra },
      ...(payload ? { payload } : {}),
    });
  const start = (id: string, length: number, headers = rw.headers) =>
    tus(headers, id, 'POST', { 'Upload-Length': String(length) });
  const patch = (
    id: string,
    offset: number,
    data: Buffer,
    headers = rw.headers
  ) =>
    tus(
      headers,
      id,
      'PATCH',
      {
        'Upload-Offset': String(offset),
        'Content-Type': 'application/offset+octet-stream',
        'Content-Length': String(data.length),
      },
      data
    );
  const get = (id: string, headers = rw.headers) =>
    inject({ url: base + '/files/' + id, headers });
  const embed = (
    id: string,
    expectedRevision: string | null,
    headers = rw.headers,
    parent = page
  ) =>
    inject({
      method: 'POST',
      url: base + '/nodes/' + parent + '/body/files',
      headers,
      payload: { fileId: id, expectedRevision },
    });
  return {
    ws,
    user,
    client,
    root,
    hidden,
    base,
    page,
    rw,
    ro,
    other,
    newNode,
    create,
    file,
    tus,
    start,
    patch,
    get,
    embed,
    issue,
    inject,
  };
}

it('resumes a scoped fixed-size attachment, preserves bytes, embeds only a ready child, and rejects other scopes', async () => {
  const f = await setup();
  expect((await f.create(f.ro.headers)).statusCode).toBe(403);
  expect((await f.create(f.other.headers)).statusCode).toBe(403);
  expect(
    (await f.create(f.rw.headers, f.page, bytes.length, '../unsafe')).statusCode
  ).toBe(400);
  const id = await f.file();
  const colleague = await createAccount();
  const otherMember = await createUser({
    workspaceId: f.ws.id,
    account: colleague,
    role: 'collaborator',
  });
  expect(
    await updateNode({
      nodeId: f.root,
      workspaceId: f.ws.id,
      userId: f.user.id,
      updater(attributes) {
        if (attributes.type !== 'space') return null;
        return {
          ...attributes,
          collaborators: {
            ...attributes.collaborators,
            [otherMember.id]: 'editor',
          },
        };
      },
    })
  ).toBe(true);
  const colleagueDevice = buildAuthHeader(
    (await createDevice({ accountId: colleague.id })).token
  );
  const colleagueKey = await f.inject({
    method: 'POST',
    url: keyPath,
    headers: colleagueDevice,
    payload: {
      workspaceId: f.ws.id,
      name: 'other file owner',
      scopes: { [f.root]: 'write' },
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    },
  });
  expect(colleagueKey.statusCode).toBe(201);
  const colleagueHeaders = buildAuthHeader(colleagueKey.json().token);
  expect((await f.start(id, bytes.length, colleagueHeaders)).statusCode).toBe(
    403
  );
  expect((await f.embed(id, null)).statusCode).toBe(403);
  expect((await f.get(id)).statusCode).toBe(404);
  expect((await f.start(id, bytes.length + 1)).statusCode).toBe(400);
  for (const header of [f.ro.headers, f.other.headers]) {
    expect((await f.start(id, bytes.length, header)).statusCode).toBe(403);
    expect((await f.tus(header, id, 'HEAD')).statusCode).toBe(403);
    expect((await f.patch(id, 0, bytes, header)).statusCode).toBe(403);
    expect((await f.tus(header, id, 'DELETE')).statusCode).toBe(403);
  }
  const start = await f.start(id, bytes.length);
  expect(start.statusCode, start.body).toBe(201);
  expect(start.headers.location).toContain(id);
  expect((await f.patch(id, 0, bytes.subarray(0, 5))).statusCode).toBe(204);
  expect((await f.tus(f.rw.headers, id, 'HEAD')).headers['upload-offset']).toBe(
    '5'
  );
  expect((await f.start(id, bytes.length)).statusCode).toBe(409);
  const last = await f.patch(id, 5, bytes.subarray(5));
  expect(last.statusCode, last.body).toBe(204);
  expect((await f.tus(f.rw.headers, id, 'HEAD')).headers['upload-offset']).toBe(
    String(bytes.length)
  );
  expect((await f.tus(f.rw.headers, id, 'DELETE')).statusCode).toBe(403);
  expect((await f.get(id, f.other.headers)).statusCode).toBe(404);
  const downloaded = await f.get(id, f.ro.headers);
  expect(downloaded.statusCode).toBe(200);
  expect(sha(downloaded.rawPayload)).toBe(sha(bytes));
  const ordinary = await f.inject({
    url: '/client/v1/workspaces/' + f.ws.id + '/files/' + id,
    headers: f.client,
  });
  expect(ordinary.statusCode).toBe(200);
  expect(sha(ordinary.rawPayload)).toBe(sha(bytes));
  const embedded = await f.embed(id, null);
  expect(embedded.statusCode, embedded.body).toBe(200);
  const revision = embedded.json().revision;
  expect((await f.embed(id, revision)).json().revision).toBe(revision);
  expect((await f.embed(id, null)).statusCode).toBe(409);
  expect((await f.embed(id, revision, f.ro.headers)).statusCode).toBe(403);
  const doc = (
    await f.inject({
      url: f.base + '/nodes/' + f.page + '/body',
      headers: f.rw.headers,
    })
  ).json();
  expect(doc.content.blocks[id]).toMatchObject({
    id,
    type: 'file',
    parentId: f.page,
  });
  const databaseId = await f.newNode('database');
  const recordId = await f.newNode('record', databaseId);
  expect((await f.embed(id, null, f.rw.headers, recordId)).statusCode).toBe(
    403
  );
  const recordFile = await f.file(0, recordId);
  expect((await f.start(recordFile, 0)).statusCode).toBe(201);
  expect(
    (await f.embed(recordFile, null, f.rw.headers, recordId)).statusCode
  ).toBe(200);
});

it('shares personal quota with ordinary storage, cancels a reservation, and supports retry', async () => {
  const previous = config.workspace;
  config.workspace = workspaceConfigSchema.parse({
    personal: { maxPerAccount: 1, maxFileSize: '9', maxStorageBytes: '10' },
  });
  try {
    const f = await setup(true);
    expect((await f.create(f.rw.headers, f.page, 10)).statusCode).toBe(413);
    const first = await f.file(8),
      second = await f.file(8);
    const attempts = await Promise.all([f.start(first, 8), f.start(second, 8)]);
    expect(attempts.map((r) => r.statusCode).sort()).toEqual([201, 413]);
    const winner = attempts[0]!.statusCode === 201 ? first : second;
    const loser = winner === first ? second : first;
    const ordinaryId = await createFileNode({
      workspaceId: f.ws.id,
      userId: f.user.id,
      parentId: f.page,
      rootId: f.root,
      size: 4,
    });
    const ordinaryUrl =
      '/client/v1/workspaces/' + f.ws.id + '/files/' + ordinaryId + '/tus';
    const ordinaryHeaders = { ...f.client, 'Tus-Resumable': '1.0.0' };
    const ordinaryStart = () =>
      f.inject({
        method: 'POST',
        url: ordinaryUrl,
        headers: { ...ordinaryHeaders, 'Upload-Length': '4' },
      });
    expect((await ordinaryStart()).statusCode).toBe(413);
    expect((await f.patch(winner, 0, Buffer.from('part'))).statusCode).toBe(
      204
    );
    expect((await f.tus(f.rw.headers, winner, 'DELETE')).statusCode).toBe(204);
    expect((await f.tus(f.rw.headers, winner, 'HEAD')).statusCode).toBe(404);
    expect((await ordinaryStart()).statusCode).toBe(201);
    expect((await f.start(loser, 8)).statusCode).toBe(413);
    expect(
      (
        await f.inject({
          method: 'DELETE',
          url: ordinaryUrl,
          headers: ordinaryHeaders,
        })
      ).statusCode
    ).toBe(204);
    expect((await f.start(loser, 8)).statusCode).toBe(201);
    expect((await f.patch(loser, 0, Buffer.from('complete'))).statusCode).toBe(
      204
    );
  } finally {
    config.workspace = previous;
  }
});

it('rechecks the key after storage writes, so a revocation cannot publish Ready or a document reference', async () => {
  const f = await setup();
  const id = await f.file();
  expect((await f.start(id, bytes.length)).statusCode).toBe(201);
  const original = storage.tusStore.write.bind(storage.tusStore);
  const spy = vi
    .spyOn(storage.tusStore, 'write')
    .mockImplementationOnce(async (...args) => {
      const offset = await original(...args);
      const revoked = await f.inject({
        method: 'DELETE',
        url: keyPath + '/' + f.rw.id,
        headers: f.client,
      });
      expect(revoked.statusCode).toBe(204);
      return offset;
    });
  try {
    const response = await f.patch(id, 0, bytes);
    expect(response.statusCode, response.body).toBe(403);
  } finally {
    spy.mockRestore();
  }
  const node = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(node.attributes).toMatchObject({ status: FileStatus.Pending });
  const upload = await database
    .selectFrom('uploads')
    .select('uploaded_at')
    .where('file_id', '=', id)
    .executeTakeFirst();
  expect(upload?.uploaded_at ?? null).toBeNull();
  expect((await f.tus(f.rw.headers, id, 'HEAD')).statusCode).toBe(403);
  expect((await f.embed(id, null)).statusCode).toBe(403);
  expect((await f.get(id, f.ro.headers)).statusCode).toBe(404);
});

it('binds idempotent file creation to its owner, parent, initial version and content digest', async () => {
  const f = await setup();
  const other = await f.issue('write');
  const id = generateId(IdType.File);
  const original = {
    fileId: id,
    name: 'retry.txt',
    size: bytes.length,
    mimeType: 'text/plain',
    sha256: sha(bytes),
  };
  const create = (payload = original, headers = f.rw.headers) =>
    f.inject({
      method: 'POST',
      url: f.base + '/nodes/' + f.page + '/files',
      headers,
      payload,
    });
  const results = await Promise.all([
    create(),
    create(original, other.headers),
  ]);
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 201]);
  expect(results.map((r) => r.json().id)).toEqual([id, id]);
  expect(
    (await create({ ...original, sha256: sha(Buffer.alloc(bytes.length, 1)) }))
      .statusCode
  ).toBe(409);
  expect((await create({ ...original, name: 'other.txt' })).statusCode).toBe(
    409
  );
  expect((await create({ ...original, sha256: '' })).statusCode).toBe(400);
  expect((await f.start(id, bytes.length)).statusCode).toBe(201);
  const bad = await f.patch(id, 0, Buffer.alloc(bytes.length, 1));
  expect(bad.statusCode, bad.body).toBe(400);
  expect((await f.get(id)).statusCode).toBe(404);
  expect((await create()).statusCode).toBe(200);
  expect((await f.start(id, bytes.length)).statusCode).toBe(201);
  expect((await f.patch(id, 0, bytes)).statusCode).toBe(204);
  expect((await create()).statusCode).toBe(200);
  expect(sha((await f.get(id)).rawPayload)).toBe(original.sha256);
  const fileRows = await database
    .selectFrom('nodes')
    .select('id')
    .where('workspace_id', '=', f.ws.id)
    .where('parent_id', '=', f.page)
    .where('type', '=', 'file')
    .execute();
  expect(fileRows).toEqual([{ id }]);

  // A normal device completing a scoped initialized file obeys the same
  // digest and fixed-size allocation contract.
  const ordinaryId = generateId(IdType.File);
  expect((await create({ ...original, fileId: ordinaryId })).statusCode).toBe(
    201
  );
  const ordinaryUrl =
    '/client/v1/workspaces/' + f.ws.id + '/files/' + ordinaryId + '/tus';
  const ordinaryHeaders = { ...f.client, 'Tus-Resumable': '1.0.0' };
  const ordinaryStart = () =>
    f.inject({
      method: 'POST',
      url: ordinaryUrl,
      headers: { ...ordinaryHeaders, 'Upload-Length': String(bytes.length) },
    });
  const ordinaryWrite = (payload: Buffer) =>
    f.inject({
      method: 'PATCH',
      url: ordinaryUrl,
      headers: {
        ...ordinaryHeaders,
        'Content-Type': 'application/offset+octet-stream',
        'Content-Length': String(payload.length),
        'Upload-Offset': '0',
      },
      payload,
    });
  expect((await ordinaryStart()).statusCode).toBe(201);
  expect((await ordinaryWrite(Buffer.alloc(bytes.length, 1))).statusCode).toBe(
    400
  );
  expect((await f.get(ordinaryId)).statusCode).toBe(404);
  expect((await ordinaryStart()).statusCode).toBe(201);
  expect((await ordinaryWrite(bytes)).statusCode).toBe(200);
  expect(sha((await f.get(ordinaryId)).rawPayload)).toBe(original.sha256);
});

it('preserves more than four simultaneous independent normal team uploads', async () => {
  const f = await setup();
  const count = 6;
  const files = await Promise.all(
    Array.from({ length: count }, () =>
      createFileNode({
        workspaceId: f.ws.id,
        userId: f.user.id,
        parentId: f.page,
        rootId: f.root,
        size: bytes.length,
      })
    )
  );
  const url = (id: string) =>
    '/client/v1/workspaces/' + f.ws.id + '/files/' + id + '/tus';
  const headers = { ...f.client, 'Tus-Resumable': '1.0.0' };
  const created = await Promise.all(
    files.map((id) =>
      f.inject({
        method: 'POST',
        url: url(id),
        headers: { ...headers, 'Upload-Length': String(bytes.length) },
      })
    )
  );
  expect(created.every((response) => response.statusCode === 201)).toBe(true);
  let entered = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const deadline = setTimeout(release, 4500);
  const original = storage.tusStore.write.bind(storage.tusStore);
  const spy = vi
    .spyOn(storage.tusStore, 'write')
    .mockImplementation(async (...args) => {
      if (++entered === count) release();
      await barrier;
      return original(...args);
    });
  try {
    const complete = await Promise.all(
      files.map((id) =>
        f.inject({
          method: 'PATCH',
          url: url(id),
          headers: {
            ...headers,
            'Upload-Offset': '0',
            'Content-Type': 'application/offset+octet-stream',
            'Content-Length': String(bytes.length),
          },
          payload: bytes,
        })
      )
    );
    expect(entered).toBe(count);
    expect(complete.map((response) => response.statusCode)).toEqual(
      Array(count).fill(200)
    );
  } finally {
    clearTimeout(deadline);
    release();
    spy.mockRestore();
  }
}, 12000);

it('preserves upload integrity and ordinary metadata on old client edits to the same version', async () => {
  const f = await setup();
  const id = generateId(IdType.File);
  const original = {
    fileId: id,
    name: 'legacy-editor.txt',
    size: bytes.length,
    mimeType: 'text/plain',
    sha256: sha(bytes),
  };
  const create = () =>
    f.inject({
      method: 'POST',
      url: f.base + '/nodes/' + f.page + '/files',
      headers: f.rw.headers,
      payload: original,
    });
  expect((await create()).statusCode).toBe(201);
  const url = '/client/v1/workspaces/' + f.ws.id + '/mutations';
  const send = async (delta: Uint8Array) => {
    const createdAt = new Date().toISOString();
    const response = await f.inject({
      method: 'POST',
      url,
      headers: f.client,
      payload: {
        mutations: [
          {
            type: 'node.update',
            id: generateId(IdType.Mutation),
            createdAt,
            data: {
              nodeId: id,
              updateId: generateId(IdType.Update),
              createdAt,
              data: encodeState(delta),
            },
          },
        ],
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().results[0].status).toBe(MutationStatus.OK);
  };
  const read = async () =>
    new YDoc((await fetchNodeUpdates(id)).map((row) => row.data));
  const initial = await read();
  const attrs = initial.getObject<FileAttributes>();
  const modern = initial.update(fileAttributesSchema, {
    ...attrs,
    metadata: { 'notion.id': 'synthetic-source' },
  })!;
  await send(modern);
  const oldClient = await read();
  const oldSchema = fileAttributesSchema.omit({
    uploadSha256: true,
    metadata: true,
  });
  const oldSnapshot = oldSchema.parse(oldClient.getObject());
  const oldDelta = oldClient.update(oldSchema, {
    ...oldSnapshot,
    name: 'Renamed by older editor',
  })!;
  await send(oldDelta);
  const persisted = (await read()).getObject<FileAttributes>();
  expect(persisted).toMatchObject({
    name: 'Renamed by older editor',
    uploadSha256: original.sha256,
    metadata: { 'notion.id': 'synthetic-source' },
  });
  const wrong = await read();
  const wrongDelta = wrong.update(fileAttributesSchema, {
    ...persisted,
    uploadSha256: sha(Buffer.alloc(bytes.length, 1)),
  })!;
  await send(wrongDelta);
  expect((await read()).getObject<FileAttributes>().uploadSha256).toBe(
    original.sha256
  );
  expect((await create()).statusCode).toBe(200);
  expect((await f.start(id, bytes.length)).statusCode).toBe(201);
  expect((await f.patch(id, 0, bytes)).statusCode).toBe(204);
  const complete = await read();
  expect(complete.getObject<FileAttributes>()).toMatchObject({
    status: FileStatus.Ready,
    metadata: { 'notion.id': 'synthetic-source' },
    uploadSha256: original.sha256,
  });
  const replaced = complete.update(fileAttributesSchema, {
    ...complete.getObject<FileAttributes>(),
    version: generateId(IdType.Version),
    status: FileStatus.Pending,
  })!;
  await send(replaced);
  const updated = (await read()).getObject<FileAttributes>();
  expect(updated.uploadSha256).toBeUndefined();
  expect(updated.metadata).toEqual({ 'notion.id': 'synthetic-source' });
  expect((await create()).statusCode).toBe(409);
});
