import { Readable } from 'node:stream';

import Fastify from 'fastify';
import {
  validatorCompiler,
  serializerCompiler,
} from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { FileStatus } from '@colanode/core';

import { db, pg } from '../helpers/notion-database';

vi.mock('@colanode/server/data/database', () => ({ database: db }));
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));
vi.mock('@colanode/server/lib/event-bus', () => ({
  eventBus: { publish: vi.fn() },
}));
vi.mock('@colanode/server/lib/nodes', () => ({
  mapNode: (row: Record<string, unknown>) => ({
    id: row.id,
    rootId: row.root_id,
    ...(row.attributes as object),
  }),
  fetchNode: async (id: string) =>
    db.selectFrom('nodes').selectAll().where('id', '=', id).executeTakeFirst(),
  fetchNodeTree: async (id: string, connection = db) => {
    const rows = [];
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const row = await connection
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) break;
      rows.unshift(row);
      id = row.parent_id ?? '';
    }
    return rows;
  },
}));
vi.mock('@colanode/server/lib/documents', () => ({ updateDocument: vi.fn() }));
vi.mock('@colanode/server/lib/notion-transfer', () => ({
  transferToNotion: vi.fn(),
}));
vi.mock('@colanode/server/lib/page-invitations', () => ({
  inviteToPage: vi.fn(),
}));
vi.mock('@colanode/server/lib/storage', () => {
  const storage = {
    download: async () => ({
      stream: Readable.from(['synthetic original']),
      contentType: 'text/plain',
    }),
  };
  return { storage, fileStorages: new Map([['primary', storage]]) };
});
vi.mock('@colanode/server/lib/usage/traffic', () => ({
  getFileTrafficSpace: vi.fn(),
  setHttpTrafficTarget: vi.fn(),
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: {
    chat: { enabled: false },
    logging: { level: 'silent' },
    storage: { provider: { type: 'file', directory: 'unused' } },
  },
}));

const { pageShareFolderScope: migration } =
  await import('@colanode/server/data/migrations/00059-page-share-folder-scope');
const { addUploadStorageLocation } =
  await import('@colanode/server/data/migrations/00080-add-upload-storage-location');
const {
  readPageSharingTree,
  getFolderSharedPageGrants,
  previewPageFolderScope,
  setPageFolderScope,
  readFolderScopePages,
} = await import('@colanode/server/lib/page-share-folder-scope');
const { getSharedPageRole } = await import('@colanode/server/lib/page-shares');
const subject = { kind: 'viewer', viewerId: 'viewer' } as const;
const mapped = (rows: Awaited<ReturnType<typeof readPageSharingTree>>) =>
  rows.map((row) => ({
    id: row.id,
    rootId: row.root_id,
    ...row.attributes,
  })) as never;
const tree = async (id = 'target') =>
  mapped(await readPageSharingTree('w', id));
const access = async (id = 'target') =>
  getFolderSharedPageGrants(await tree(id), 'viewer');
const add = async (
  id: string,
  type: string,
  parentId: string | null,
  rootId = 'space',
  workspaceId = 'w'
) => {
  await pg.query(
    'INSERT INTO nodes(id,workspace_id,root_id,parent_id,type,attributes) VALUES($1,$2,$3,$4,$5,$6)',
    [
      id,
      workspaceId,
      rootId,
      parentId,
      type,
      JSON.stringify({
        type,
        name: id,
        ...(type === 'database' && { fields: {} }),
        ...(parentId
          ? { parentId }
          : { collaborators: { admin: 'admin', otherAdmin: 'admin' } }),
      }),
    ]
  );
};

beforeAll(async () => {
  await pg.exec(`CREATE TABLE accounts(id text primary key,status int);
    CREATE TABLE workspaces(id text primary key,status int);
    CREATE TABLE users(id text primary key,account_id text,workspace_id text,status int,role text,name text DEFAULT 'User',email text DEFAULT 'synthetic@example.invalid');
    CREATE TABLE nodes(id text primary key,workspace_id text,root_id text,parent_id text,type text,attributes jsonb,revision text NOT NULL DEFAULT '1',created_at timestamptz DEFAULT now(),created_by text DEFAULT 'admin');
    CREATE TABLE space_download_limits(space_id text primary key,downloads text);
    CREATE TABLE page_shares(page_id text,viewer_id text,role text DEFAULT 'viewer',include_everything boolean NOT NULL DEFAULT false,PRIMARY KEY(page_id,viewer_id));
    CREATE TABLE workspace_groups(id text,workspace_id text,name text);
    CREATE TABLE workspace_group_members(workspace_id text,group_id text,user_id text);
    CREATE TABLE workspace_group_grants(workspace_id text,group_id text,target_id text,role text,created_by text,include_everything boolean NOT NULL DEFAULT false,PRIMARY KEY(group_id,target_id));`);
  await pg.exec(`CREATE TABLE documents(id text primary key,workspace_id text,content jsonb,revision text);
    CREATE TABLE uploads(file_id text,path text,uploaded_at timestamptz,created_by text DEFAULT 'admin',mime_type text DEFAULT 'text/plain');`);
  await migration.up(db);
  await addUploadStorageLocation.up(db);
});
beforeEach(async () => {
  await pg.exec(`TRUNCATE documents,uploads,page_share_scope_previews,page_shares,workspace_group_grants,workspace_group_members,workspace_groups,nodes,users,accounts,workspaces CASCADE;
    INSERT INTO accounts VALUES('a',1);
    INSERT INTO workspaces VALUES('w',1),('foreign',1);
    INSERT INTO users(id,account_id,workspace_id,status,role) VALUES('admin','a','w',1,'owner'),('otherAdmin','a','w',1,'owner'),('viewer','a','w',1,'guest');`);
  await add('space', 'space', null);
  await add('outside', 'page', 'space');
  await add('root', 'page', 'space');
  await add('direct', 'page', 'root');
  await add('f1', 'folder', 'root');
  await add('f2', 'folder', 'f1');
  await add('target', 'page', 'f2');
  await add('child', 'page', 'target');
  await add('ownDB', 'database', 'target');
  await add('row', 'record', 'ownDB');
  await add('rowChild', 'page', 'row');
  await add('folderDB', 'database', 'f2');
  await add('folderFile', 'file', 'f2');
  await pg.exec(
    "INSERT INTO page_shares(page_id,viewer_id,role) VALUES('root','viewer','editor')"
  );
});
afterAll(() => db.destroy());

it('defaults old grants OFF, previews only folder pages, adds viewer without extending strict/export grants', async () => {
  expect(await access()).toEqual([]);
  expect(await getSharedPageRole(await tree('direct'), 'viewer')).toBe(
    'editor'
  );
  const preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  expect(preview.includeFolderDescendants).toBe(false);
  expect(preview.pages.map((page) => page.id)).toEqual(['child', 'target']);
  expect(
    preview.pages
      .find((page) => page.id === 'target')!
      .path.map((node) => node.id)
  ).toEqual(['f1', 'f2']);
  await setPageFolderScope(
    'w',
    'admin',
    'root',
    subject,
    true,
    preview.previewToken
  );
  expect(await access()).toMatchObject([{ page_id: 'root', role: 'viewer' }]);
  expect(await access('child')).toHaveLength(1);
  expect(await access('rowChild')).toEqual([]);
  expect(await getSharedPageRole(await tree(), 'viewer')).toBeNull();
  await pg.exec(
    "INSERT INTO page_shares(page_id,viewer_id,role) VALUES('target','viewer','editor')"
  );
  expect(await getSharedPageRole(await tree(), 'viewer')).toBe('editor');
  await setPageFolderScope('w', 'admin', 'root', subject, false);
  expect(await access()).toEqual([]);
  expect(await getSharedPageRole(await tree(), 'viewer')).toBe('editor');
});

it('requires an admin, current active grant, matching actor and unexpired one-use preview', async () => {
  await expect(
    previewPageFolderScope('w', 'viewer', 'root', subject)
  ).rejects.toMatchObject({ statusCode: 404 });
  await expect(
    setPageFolderScope('w', 'admin', 'root', subject, true)
  ).rejects.toMatchObject({ statusCode: 409 });
  let preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  await expect(
    setPageFolderScope(
      'w',
      'otherAdmin',
      'root',
      subject,
      true,
      preview.previewToken
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  await pg.exec("UPDATE page_share_scope_previews SET expires_at='2000-01-01'");
  await expect(
    setPageFolderScope(
      'w',
      'admin',
      'root',
      subject,
      true,
      preview.previewToken
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  await setPageFolderScope(
    'w',
    'admin',
    'root',
    subject,
    true,
    preview.previewToken
  );
  await expect(
    setPageFolderScope(
      'w',
      'admin',
      'root',
      subject,
      true,
      preview.previewToken
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  await pg.exec("UPDATE users SET status=0 WHERE id='viewer'");
  expect(await access()).toEqual([]);
  await expect(
    setPageFolderScope('w', 'admin', 'root', subject, false)
  ).rejects.toMatchObject({ statusCode: 404 });
});

it('rejects previews after hierarchy, grant role or delete/recreate generation changes', async () => {
  let preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  await add('newPage', 'page', 'f2');
  await expect(
    setPageFolderScope(
      'w',
      'admin',
      'root',
      subject,
      true,
      preview.previewToken
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  await pg.exec("UPDATE page_shares SET role='viewer'");
  await expect(
    setPageFolderScope(
      'w',
      'admin',
      'root',
      subject,
      true,
      preview.previewToken
    )
  ).rejects.toMatchObject({ statusCode: 409 });
  preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  await pg.exec(
    "DELETE FROM page_shares;INSERT INTO page_shares(page_id,viewer_id,role) VALUES('root','viewer','viewer')"
  );
  await expect(
    setPageFolderScope(
      'w',
      'admin',
      'root',
      subject,
      true,
      preview.previewToken
    )
  ).rejects.toMatchObject({ statusCode: 409 });
});

it('follows OFF, revocation, moves, real roots and rejects malformed parent chains', async () => {
  const preview = await previewPageFolderScope('w', 'admin', 'root', subject);
  await setPageFolderScope(
    'w',
    'admin',
    'root',
    subject,
    true,
    preview.previewToken
  );
  await pg.exec(
    "UPDATE nodes SET parent_id='outside',attributes=jsonb_set(attributes,'{parentId}','\"outside\"') WHERE id='target'"
  );
  expect(await access()).toEqual([]);
  await pg.exec(
    "UPDATE nodes SET parent_id='f2',attributes=jsonb_set(attributes,'{parentId}','\"f2\"'),root_id='another' WHERE id='target'"
  );
  expect(await access()).toEqual([]);
  await pg.exec(
    "UPDATE nodes SET root_id='space',workspace_id='foreign' WHERE id='target'"
  );
  expect(await access()).toEqual([]);
  await pg.exec(
    "UPDATE nodes SET workspace_id='w',parent_id='target' WHERE id='target'"
  );
  expect(await readPageSharingTree('w', 'target')).toEqual([]);
  await pg.exec(
    "UPDATE nodes SET parent_id='f2',attributes=jsonb_set(attributes,'{parentId}','\"f2\"') WHERE id='target';DELETE FROM page_shares"
  );
  expect(await access()).toEqual([]);
});

it('combines group and individual scopes without widening roles or retaining revoked membership', async () => {
  await pg.exec(
    "INSERT INTO workspace_groups VALUES('g','w','Team');INSERT INTO workspace_group_members VALUES('w','g','viewer');INSERT INTO workspace_group_grants(workspace_id,group_id,target_id,role,created_by) VALUES('w','g','root','editor','admin')"
  );
  const group = { kind: 'group', groupId: 'g' } as const;
  const preview = await previewPageFolderScope('w', 'admin', 'root', group);
  await setPageFolderScope(
    'w',
    'admin',
    'root',
    group,
    true,
    preview.previewToken
  );
  expect(await access()).toMatchObject([
    { page_id: 'root', role: 'viewer', groupId: 'g' },
  ]);
  await pg.exec('DELETE FROM workspace_group_members');
  expect(await access()).toEqual([]);
  await pg.exec(
    "INSERT INTO workspace_group_members VALUES('w','g','viewer');UPDATE workspace_group_grants SET include_folder_descendants=false"
  );
  expect(await access()).toEqual([]);
  expect(await getSharedPageRole(await tree('direct'), 'viewer')).toBe(
    'editor'
  );
});

it('keeps the chat deny and requires a real null-parent Space root', async () => {
  await add('channel', 'channel', 'space');
  await pg.exec(
    "UPDATE nodes SET parent_id='channel',attributes=jsonb_set(attributes,'{parentId}','\"channel\"') WHERE id='root'"
  );
  await expect(
    previewPageFolderScope('w', 'admin', 'root', subject)
  ).rejects.toMatchObject({ statusCode: 404 });
  expect(await access()).toEqual([]);
  await pg.exec(
    "UPDATE nodes SET parent_id='space',attributes=jsonb_set(attributes,'{parentId}','\"space\"') WHERE id='root';UPDATE nodes SET parent_id='outside' WHERE id='space'"
  );
  expect(await readPageSharingTree('w', 'target')).toEqual([]);
  expect((await readFolderScopePages('w', 'root', 'space')).pages).toEqual([]);
});

it('uses actual HTTP sharing and file routes for preview, ON/OFF, viewer-only body and preserved DB/export boundaries', async () => {
  const { pageSharesRoutes } =
    await import('@colanode/server/api/client/routes/workspaces/page-shares');
  const { groupRoutes } =
    await import('@colanode/server/api/client/routes/workspaces/groups');
  const { fileDownloadRoute } =
    await import('@colanode/server/api/client/routes/workspaces/files/file-download');
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook('onRequest', async (request) => {
    const id = String(request.headers.actor ?? 'viewer');
    const user = await db
      .selectFrom('users')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    Object.assign(request, {
      workspace: { id: 'w', user: { ...user, groupRoles: {} } },
    });
  });
  app.register(pageSharesRoutes, { prefix: '/:workspaceId/pages' });
  app.register(groupRoutes, { prefix: '/:workspaceId/groups' });
  app.register(fileDownloadRoute, { prefix: '/:workspaceId/files' });
  const call = (
    url: string,
    method: 'GET' | 'POST' | 'PUT' = 'GET',
    payload?: object,
    actor = 'viewer'
  ) => app.inject({ url: '/w' + url, method, payload, headers: { actor } });
  try {
    await add('shown', 'file', 'target');
    await add('unplaced', 'file', 'target');
    await add('misroot', 'file', 'target', 'another');
    await pg.query(
      "UPDATE nodes SET attributes=attributes || $1::jsonb WHERE type='file'",
      [
        JSON.stringify({
          status: FileStatus.Ready,
          subtype: 'other',
          mimeType: 'text/plain',
          size: 18,
        }),
      ]
    );
    const body = {
      type: 'rich_text',
      blocks: {
        text: {
          id: 'text',
          parentId: 'target',
          type: 'paragraph',
          index: 'a0',
          content: [{ type: 'text', text: 'Synthetic body sentinel' }],
        },
        shown: { id: 'shown', parentId: 'target', type: 'file', index: 'a1' },
        folderFile: {
          id: 'folderFile',
          parentId: 'target',
          type: 'file',
          index: 'a2',
        },
        misroot: {
          id: 'misroot',
          parentId: 'target',
          type: 'file',
          index: 'a3',
        },
      },
    };
    await pg.query("INSERT INTO documents VALUES('target','w',$1,'1')", [
      JSON.stringify(body),
    ]);
    await pg.exec(
      "INSERT INTO uploads VALUES('shown','synthetic-shown',now()),('unplaced','synthetic-unplaced',now()),('folderFile','synthetic-folder',now())"
    );
    expect((await call('/pages/target')).statusCode).toBe(404);
    expect((await call('/files/shown')).statusCode).toBe(403);
    expect(
      (
        await call('/pages/root/folder-descendants/preview', 'POST', {
          subject,
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await call(
          '/pages/root/viewers',
          'PUT',
          { viewerId: 'viewer', enabled: true, includeFolderDescendants: true },
          'admin'
        )
      ).statusCode
    ).toBe(409);
    const preview = await call(
      '/pages/root/folder-descendants/preview',
      'POST',
      { subject },
      'admin'
    );
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.headers['cache-control']).toBe('private, no-store');
    const on = await call(
      '/pages/root/viewers',
      'PUT',
      {
        viewerId: 'viewer',
        enabled: true,
        includeFolderDescendants: true,
        previewToken: preview.json().previewToken,
      },
      'admin'
    );
    expect(on.statusCode, on.body).toBe(200);
    const root = await call('/pages/root');
    expect(root.json().pages.map((page: { id: string }) => page.id)).toEqual([
      'direct',
      'target',
    ]);
    expect(
      root.json().folderPaths.target.map((folder: { id: string }) => folder.id)
    ).toEqual(['f1', 'f2']);
    const target = await call('/pages/target');
    expect(target.statusCode, target.body).toBe(200);
    expect(target.json().canEdit).toBe(false);
    expect(target.json().files.map((file: { id: string }) => file.id)).toEqual([
      'shown',
    ]);
    expect(target.json().databases).toEqual([]);
    expect(target.json().linkedDatabasePlacements).toEqual([]);
    expect((await call('/files/shown')).body).toBe('synthetic original');
    expect((await call('/files/unplaced')).statusCode).toBe(403);
    expect((await call('/files/folderFile')).statusCode).toBe(403);
    expect((await call('/files/misroot')).statusCode).toBe(403);
    expect((await call('/pages/target/databases/ownDB')).statusCode).toBe(404);
    expect((await call('/pages/target/export')).statusCode).toBe(404);
    expect((await call('/pages/target/linked-databases/link')).statusCode).toBe(
      404
    );
    const write = await call('/pages/target', 'PUT', {
      revision: '1',
      content: { type: 'rich_text', blocks: {} },
    });
    expect([403, 404]).toContain(write.statusCode);
    const docs = await import('@colanode/server/lib/documents');
    expect(docs.updateDocument).not.toHaveBeenCalled();
    expect(
      (
        await call(
          '/pages/root/viewers',
          'PUT',
          { viewerId: 'viewer', enabled: true, role: 'viewer' },
          'admin'
        )
      ).statusCode
    ).toBe(200);
    expect(
      (
        await db
          .selectFrom('page_shares')
          .select('include_folder_descendants')
          .where('page_id', '=', 'root')
          .executeTakeFirstOrThrow()
      ).include_folder_descendants
    ).toBe(true);
    expect(
      (
        await call(
          '/pages/root/viewers',
          'PUT',
          {
            viewerId: 'viewer',
            enabled: true,
            includeFolderDescendants: false,
          },
          'admin'
        )
      ).statusCode
    ).toBe(200);
    expect((await call('/pages/target')).statusCode).toBe(404);
    expect((await call('/files/shown')).statusCode).toBe(403);
    await pg.exec(
      "INSERT INTO workspace_groups VALUES('g','w','Team');INSERT INTO workspace_group_members VALUES('w','g','viewer');INSERT INTO workspace_group_grants(workspace_id,group_id,target_id,role,created_by) VALUES('w','g','root','editor','admin')"
    );
    const groupPreview = await call(
      '/pages/root/folder-descendants/preview',
      'POST',
      { subject: { kind: 'group', groupId: 'g' } },
      'admin'
    );
    expect(groupPreview.statusCode, groupPreview.body).toBe(200);
    const groupOn = await call(
      '/groups/manage',
      'POST',
      {
        action: 'grant.set',
        targetId: 'root',
        groupId: 'g',
        includeFolderDescendants: true,
        previewToken: groupPreview.json().previewToken,
      },
      'admin'
    );
    expect(groupOn.statusCode, groupOn.body).toBe(200);
    expect((await call('/pages/target')).json()).toMatchObject({
      canEdit: false,
      groupSources: [{ groupId: 'g', role: 'viewer' }],
    });
    await pg.exec(
      "UPDATE nodes SET parent_id='outside',attributes=jsonb_set(attributes,'{parentId}','\"outside\"') WHERE id='target'"
    );
    expect((await call('/pages/target')).statusCode).toBe(404);
    await pg.exec(
      "UPDATE nodes SET parent_id='f2',attributes=jsonb_set(attributes,'{parentId}','\"f2\"') WHERE id='target';DELETE FROM workspace_group_members"
    );
    expect((await call('/pages/target')).statusCode).toBe(404);
    await pg.exec(
      "INSERT INTO workspace_group_members VALUES('w','g','viewer');UPDATE nodes SET attributes=jsonb_set(attributes,'{collaborators,viewer}','\"editor\"') WHERE id='space'"
    );
    expect((await call('/pages/target')).json().canEdit).toBe(true);
    expect((await call('/pages/target/export')).statusCode).toBe(200);
    await pg.exec(
      "UPDATE nodes SET attributes=attributes #- '{collaborators,viewer}' WHERE id='space'"
    );
    expect((await call('/pages/target')).json().canEdit).toBe(false);
    await pg.exec(
      "INSERT INTO page_shares(page_id,viewer_id,role) VALUES('target','viewer','editor')"
    );
    expect((await call('/pages/target')).json().canEdit).toBe(true);
    expect((await call('/pages/target/databases/ownDB')).statusCode).toBe(200);
    expect(
      (await call('/pages/mine'))
        .json()
        .pages.map((page: { id: string }) => page.id)
    ).toContain('target');
    expect(
      (
        await call(
          '/groups/manage',
          'POST',
          {
            action: 'grant.set',
            targetId: 'root',
            groupId: 'g',
            includeFolderDescendants: false,
          },
          'admin'
        )
      ).statusCode
    ).toBe(200);
    expect((await call('/pages/target')).json().canEdit).toBe(true);
    await pg.exec("DELETE FROM page_shares WHERE page_id='target'");
    expect((await call('/pages/target')).statusCode).toBe(404);
  } finally {
    await app.close();
  }
});

it('rolls migration down and reapplies with every existing scope OFF', async () => {
  await migration.down!(db);
  await migration.up(db);
  const rows = await db
    .selectFrom('page_shares')
    .select('include_folder_descendants')
    .execute();
  expect(rows.map((row) => row.include_folder_descendants)).toEqual([false]);
});
