import { afterAll, expect, it } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode, updateNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

it('keeps legacy sharing OFF and explicitly adds only folder descendant viewer access through authenticated APIs', async () => {
  const ownerAccount = await createAccount(),
    viewerAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: ownerAccount.id });
  const owner = await createUser({
    account: ownerAccount,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const viewer = await createUser({
    account: viewerAccount,
    workspaceId: workspace.id,
    role: 'guest',
  });
  const ownerHeaders = buildAuthHeader(
    (await createDevice({ accountId: ownerAccount.id })).token
  );
  const viewerHeaders = buildAuthHeader(
    (await createDevice({ accountId: viewerAccount.id })).token
  );
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: owner.id,
  });
  const fixture = { workspaceId: workspace.id, userId: owner.id, rootId };
  const pageId = await createPageNode({
    ...fixture,
    parentId: rootId,
    name: 'Shared root',
  });
  const folder = generateId(IdType.Folder);
  expect(
    await createNode({
      ...fixture,
      nodeId: folder,
      attributes: { type: 'folder', parentId: pageId, name: 'Folder' },
    })
  ).toBe(true);
  const target = await createPageNode({
    ...fixture,
    parentId: folder,
    name: 'Folder page',
  });
  const sibling = await createPageNode({
    ...fixture,
    parentId: rootId,
    name: 'Outside',
  });
  const blockId = generateId(IdType.Block);
  await createDocument({
    ...fixture,
    nodeId: target,
    content: {
      type: 'rich_text',
      blocks: {
        [blockId]: {
          id: blockId,
          parentId: target,
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text: 'Retained body sentinel' }],
        },
      },
    },
  });
  const base = `/client/v1/workspaces/${workspace.id}/page-shares`;
  const read = (id: string) =>
    app.inject({ url: `${base}/${id}`, headers: viewerHeaders });
  const set = (body: object) =>
    app.inject({
      url: `${base}/${pageId}/viewers`,
      method: 'PUT',
      headers: ownerHeaders,
      payload: { viewerId: viewer.id, enabled: true, ...body },
    });
  expect((await set({})).statusCode).toBe(200);
  expect((await read(target)).statusCode).toBe(404);
  const row = () =>
    database
      .selectFrom('page_shares')
      .selectAll()
      .where('page_id', '=', pageId)
      .where('viewer_id', '=', viewer.id)
      .executeTakeFirstOrThrow();
  expect((await row()).include_folder_descendants).toBe(false);
  expect((await set({ includeFolderDescendants: true })).statusCode).toBe(409);
  const preview = await app.inject({
    url: `${base}/${pageId}/folder-descendants/preview`,
    method: 'POST',
    headers: ownerHeaders,
    payload: { subject: { kind: 'viewer', viewerId: viewer.id } },
  });
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.json().pages.map((page: { id: string }) => page.id)).toEqual([
    target,
  ]);
  expect(
    (
      await set({
        includeFolderDescendants: true,
        previewToken: preview.json().previewToken,
      })
    ).statusCode
  ).toBe(200);
  const visible = await read(target);
  expect(visible.statusCode, visible.body).toBe(200);
  expect(visible.json().canEdit).toBe(false);
  expect(JSON.stringify(visible.json().content)).toContain(
    'Retained body sentinel'
  );
  expect((await read(sibling)).statusCode).toBe(404);
  const edit = await app.inject({
    url: `${base}/${target}`,
    method: 'PUT',
    headers: viewerHeaders,
    payload: {
      revision: visible.json().revision,
      content: { type: 'rich_text', blocks: {} },
    },
  });
  expect(edit.statusCode).toBe(403);
  expect(
    (
      await app.inject({
        url: `${base}/${target}/export`,
        headers: viewerHeaders,
      })
    ).statusCode
  ).toBe(404);
  expect((await set({ role: 'editor' })).statusCode).toBe(200);
  expect((await row()).include_folder_descendants).toBe(true);
  expect((await read(target)).json().canEdit).toBe(false);
  expect(
    await updateNode({
      ...fixture,
      nodeId: target,
      updater: (current) => ({ ...current, parentId: sibling }),
    })
  ).toBe(true);
  expect((await read(target)).statusCode).toBe(404);
  expect(
    await updateNode({
      ...fixture,
      nodeId: target,
      updater: (current) => ({ ...current, parentId: folder }),
    })
  ).toBe(true);
  expect((await read(target)).statusCode).toBe(200);
  expect((await set({ includeFolderDescendants: false })).statusCode).toBe(200);
  expect((await row()).role).toBe('editor');
  expect((await read(target)).statusCode).toBe(404);
});
