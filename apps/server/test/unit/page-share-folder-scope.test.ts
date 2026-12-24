import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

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
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: { chat: { enabled: false } },
}));

const { pageShareFolderScope: migration } =
  await import('@colanode/server/data/migrations/00059-page-share-folder-scope');
const {
  readPageSharingTree,
  getFolderSharedPageGrants,
  previewPageFolderScope,
  setPageFolderScope,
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
    CREATE TABLE users(id text primary key,account_id text,workspace_id text,status int,role text);
    CREATE TABLE nodes(id text primary key,workspace_id text,root_id text,parent_id text,type text,attributes jsonb,revision text NOT NULL DEFAULT '1');
    CREATE TABLE page_shares(page_id text,viewer_id text,role text DEFAULT 'viewer',PRIMARY KEY(page_id,viewer_id));
    CREATE TABLE workspace_groups(id text,workspace_id text,name text);
    CREATE TABLE workspace_group_members(workspace_id text,group_id text,user_id text);
    CREATE TABLE workspace_group_grants(workspace_id text,group_id text,target_id text,role text,created_by text,PRIMARY KEY(group_id,target_id));`);
  await migration.up(db);
});
beforeEach(async () => {
  await pg.exec(`TRUNCATE page_share_scope_previews,page_shares,workspace_group_grants,workspace_group_members,workspace_groups,nodes,users,accounts,workspaces CASCADE;
    INSERT INTO accounts VALUES('a',1);
    INSERT INTO workspaces VALUES('w',1),('foreign',1);
    INSERT INTO users VALUES('admin','a','w',1,'owner'),('otherAdmin','a','w',1,'owner'),('viewer','a','w',1,'guest');`);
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
