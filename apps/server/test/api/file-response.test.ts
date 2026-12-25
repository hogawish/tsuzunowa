import { Readable } from 'node:stream';

import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { FileStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { updateNode } from '@colanode/server/lib/nodes';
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

beforeAll(async () => {
  await app.ready();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
});

const body = 'stored content';

const createMember = async (workspaceId: string) => {
  const account = await createAccount();
  const user = await createUser({ workspaceId, account, role: 'collaborator' });
  const { token } = await createDevice({ accountId: account.id });
  return { userId: user.id, token };
};

/** Stores a file and reads it back, from a storage that keeps types or not. */
const store = async (
  name: string,
  mimeType: string,
  storedType: string | undefined
) => {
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
    name,
    mimeType,
    size: body.length,
  });
  await updateNode({
    nodeId: fileId,
    userId: user.id,
    workspaceId: workspace.id,
    updater: (attributes) =>
      attributes.type === 'file'
        ? { ...attributes, status: FileStatus.Ready }
        : null,
  });
  const path = `files/${workspace.id}/${fileId}`;
  await database
    .insertInto('uploads')
    .values({
      file_id: fileId,
      upload_id: fileId,
      workspace_id: workspace.id,
      root_id: rootId,
      mime_type: mimeType,
      size: body.length,
      path,
      version_id: 'v1',
      created_at: new Date(),
      created_by: user.id,
      uploaded_at: new Date(),
    })
    .execute();
  const download = vi
    .spyOn(storage, 'download')
    .mockImplementation(async () => ({
      stream: Readable.from([Buffer.from(body)]),
      contentType: storedType,
    }));
  const get = (headers?: Record<string, string>) =>
    app.inject({
      url: `/client/v1/workspaces/${workspace.id}/files/${fileId}`,
      headers,
    });
  return { download, get, headers: buildAuthHeader(token), workspace };
};

describe.each([
  ['keeps the type', true],
  ['does not keep the type', false],
])('a file from a storage that %s', (_, typed) => {
  it.each([
    ['page.html', 'text/html'],
    ['page.html', 'text/html; charset=utf-8'],
    ['page.xhtml', 'application/xhtml+xml'],
    ['picture.svg', 'image/svg+xml'],
    ['picture.svg', 'IMAGE/SVG+XML'],
    ['data.xml', 'text/xml'],
    ['script.js', 'text/javascript'],
    ['document.pdf', 'application/pdf'],
    ['unknown.bin', 'image/something-new'],
    ['none', 'none'],
  ])('is saved when it is %s of type %s', async (name, mimeType) => {
    const { get, headers } = await store(
      name,
      mimeType,
      typed ? mimeType : undefined
    );
    const response = await get(headers);

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(body);
    expect(response.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${name}"; filename*=UTF-8''${name}`,
      'x-content-type-options': 'nosniff',
    });
  });

  it.each([
    ['image/png', 'image/png'],
    ['image/jpeg', 'image/jpeg'],
    ['image/webp', 'image/webp'],
    ['Image/GIF; name=a', 'image/gif'],
    ['audio/mpeg', 'audio/mpeg'],
    ['video/mp4', 'video/mp4'],
    ['video/quicktime', 'video/quicktime'],
  ])('keeps the type %s', async (mimeType, expected) => {
    const { get, headers } = await store(
      'media',
      mimeType,
      typed ? mimeType : undefined
    );
    const response = await get(headers);

    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(body);
    expect(response.headers['content-type']).toBe(expected);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-disposition']).toBeUndefined();
  });
});

describe('the name of a saved file', () => {
  const read = async (name: string) => {
    const { get, headers } = await store(name, 'text/html', undefined);
    const response = await get(headers);
    expect(response.statusCode).toBe(200);
    return String(response.headers['content-disposition']);
  };

  it.each([
    '見積書(最終版).html',
    '写真 📷.html',
    'it\'s "50%" a*b;c.html',
    'back\\slash.html',
  ])('is kept: %s', async (name) => {
    const disposition = await read(name);
    expect(disposition).toMatch(
      /^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''[\w.!~%-]+$/
    );
    expect(decodeURIComponent(disposition.split("UTF-8''")[1]!)).toBe(name);
  });

  it('leaves out what a header cannot hold', async () => {
    expect(await read('a\r\nb.html')).toBe(
      'attachment; filename="a__b.html"; filename*=UTF-8\'\'a__b.html'
    );
  });

  it('is limited in length', async () => {
    for (const name of ['名'.repeat(5000), 'a' + '📷'.repeat(5000)])
      expect((await read(name)).length).toBeLessThan(3000);
  });
});

it('gives nothing to those who may not read the file', async () => {
  const { download, get, workspace } = await store(
    'page.html',
    'text/html',
    'text/html'
  );
  const member = await createMember(workspace.id);

  for (const [headers, status] of [
    [undefined, 401],
    [buildAuthHeader(member.token), 403],
  ] as const) {
    const response = await get(headers);
    expect(response.statusCode).toBe(status);
    expect(response.body).not.toContain(body);
    expect(response.headers['content-disposition']).toBeUndefined();
  }
  expect(download).not.toHaveBeenCalled();
});
