import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FileStatus,
  generateId,
  IdType,
  type NodeAttributes,
  type PageExportSnapshot,
} from '@colanode/core';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

describe('what an export says for another Tsuzunowa workspace', () => {
  let fixture: { workspaceId: string; userId: string; rootId: string };
  let headers: Record<string, string>;
  let guestHeaders: Record<string, string>;
  let guestId: string;

  const add = async (type: IdType, attributes: NodeAttributes) => {
    const nodeId = generateId(type);
    expect(await createNode({ ...fixture, nodeId, attributes })).toBeTruthy();
    return nodeId;
  };
  const addFile = (
    parentId: string,
    name: string,
    subtype: 'image' | 'other' = 'other',
    status = FileStatus.Ready
  ) =>
    add(IdType.File, {
      type: 'file',
      parentId,
      name,
      originalName: name,
      mimeType: subtype === 'image' ? 'image/png' : 'text/plain',
      extension: '',
      subtype,
      size: 7,
      version: '1',
      status,
    });
  const request = (id: string, offset = 0, auth = headers) =>
    app.inject({
      url: `/client/v1/workspaces/${fixture.workspaceId}/page-shares/${id}/export?offset=${offset}`,
      headers: auth,
    });
  const read = async (id: string, auth = headers) => {
    const response = await request(id, 0, auth);
    expect(response.statusCode).toBe(200);
    return response.json() as PageExportSnapshot;
  };

  beforeAll(async () => {
    const [owner, guest] = [await createAccount(), await createAccount()];
    const workspace = await createWorkspace({ createdBy: owner.id });
    const user = await createUser({
      account: owner,
      workspaceId: workspace.id,
      role: 'owner',
    });
    const viewer = await createUser({
      account: guest,
      workspaceId: workspace.id,
      role: 'guest',
    });
    guestId = viewer.id;
    headers = buildAuthHeader(
      (await createDevice({ accountId: owner.id })).token
    );
    guestHeaders = buildAuthHeader(
      (await createDevice({ accountId: guest.id })).token
    );
    fixture = {
      workspaceId: workspace.id,
      userId: user.id,
      rootId: await createSpaceNode({
        workspaceId: workspace.id,
        userId: user.id,
      }),
    };
  });

  it('gives the views, icon and lock of a database once', async () => {
    const avatar = generateId(IdType.Icon);
    const database = await add(IdType.Database, {
      type: 'database',
      parentId: fixture.rootId,
      name: 'Tasks',
      avatar,
      locked: true,
      fields: {},
      metadata: { 'tsuzunowa.id': 'earlier-id', 'notion.id': 'elsewhere' },
    });
    const view = await add(IdType.DatabaseView, {
      type: 'database_view',
      parentId: database,
      name: 'Board',
      layout: 'board',
      index: 'a0',
      nameWidth: 200,
    });
    const { transfer } = await read(database);
    expect(transfer).toMatchObject({
      originId: 'earlier-id',
      avatar,
      locked: true,
      files: [],
      views: [{ id: view, name: 'Board', layout: 'board', nameWidth: 200 }],
    });
    expect(Date.parse(transfer!.createdAt)).toBeGreaterThan(0);
    const next = (await request(database, 200)).json() as PageExportSnapshot;
    expect(next.transfer).toBeUndefined();
  });

  it('says that a page is locked', async () => {
    const page = { type: 'page', parentId: fixture.rootId, name: 'Rules' };
    const open = await add(IdType.Page, page as NodeAttributes);
    const locked = await add(IdType.Page, {
      ...page,
      locked: true,
    } as NodeAttributes);
    expect((await read(open)).transfer).not.toHaveProperty('locked');
    expect((await read(locked)).transfer).toMatchObject({ locked: true });
  });

  it('says that a row is locked', async () => {
    const databaseId = await add(IdType.Database, {
      type: 'database',
      parentId: fixture.rootId,
      name: 'Shots',
      fields: {},
    });
    const row = {
      type: 'record',
      parentId: databaseId,
      databaseId,
      name: 'Row',
      fields: {},
    };
    const open = await add(IdType.Record, row as NodeAttributes);
    const locked = await add(IdType.Record, {
      ...row,
      locked: true,
    } as NodeAttributes);
    expect((await read(open)).transfer).not.toHaveProperty('locked');
    expect((await read(locked)).transfer).toMatchObject({ locked: true });
  });

  it('lists the files of a folder, of a body and the cover, and no other', async () => {
    const folder = await add(IdType.Folder, {
      type: 'folder',
      parentId: fixture.rootId,
      name: 'Folder',
    });
    const inFolder = await addFile(folder, 'plan.txt');
    await addFile(folder, 'unfinished.txt', 'other', FileStatus.Pending);
    expect((await read(folder)).transfer!.files).toEqual([
      {
        id: inFolder,
        name: 'plan.txt',
        subtype: 'other',
        mimeType: 'text/plain',
        size: 7,
      },
    ]);

    const database = await add(IdType.Database, {
      type: 'database',
      parentId: fixture.rootId,
      name: 'Rows',
      fields: {},
    });
    const coverFileId = generateId(IdType.File);
    const record = await add(IdType.Record, {
      type: 'record',
      parentId: database,
      databaseId: database,
      name: 'Row',
      fields: {},
      coverFileId,
    });
    expect(
      await createNode({
        ...fixture,
        nodeId: coverFileId,
        attributes: {
          type: 'file',
          parentId: record,
          name: 'cover.png',
          originalName: 'cover.png',
          mimeType: 'image/png',
          extension: '',
          subtype: 'image',
          size: 7,
          version: '1',
          status: FileStatus.Ready,
        },
      })
    ).toBeTruthy();
    const shown = await addFile(record, 'shown.txt');
    await addFile(record, 'removed from the body.txt');
    await createDocument({
      ...fixture,
      nodeId: record,
      content: {
        type: 'rich_text',
        blocks: {
          [shown]: { id: shown, parentId: record, type: 'file', index: 'a0' },
        },
      },
    });
    const row = await read(record);
    expect(row.transfer).toMatchObject({ coverFileId });
    expect(row.transfer!.files.map((file) => file.id).sort()).toEqual(
      [coverFileId, shown].sort()
    );
    // What the Notion exports read stays as it was.
    expect(row.files.map((file) => file.id)).toEqual([shown]);
  });

  it('is for those who can read the page', async () => {
    const page = await add(IdType.Page, {
      type: 'page',
      parentId: fixture.rootId,
      name: 'Shared later',
    });
    expect((await request(page, 0, guestHeaders)).statusCode).toBe(404);
    const shared = await app.inject({
      method: 'PUT',
      url: `/client/v1/workspaces/${fixture.workspaceId}/page-shares/${page}/viewers`,
      headers,
      payload: { viewerId: guestId, enabled: true },
    });
    expect(shared.statusCode).toBe(200);
    const snapshot = await read(page, guestHeaders);
    expect(snapshot.transfer!.files).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain(guestId);
  });
});
