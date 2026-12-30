import { PGlite } from '@electric-sql/pglite';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import type { DatabaseSchema } from '@colanode/server/data/schema';
import type { WorkspaceContext } from '@colanode/server/types/api';
const state = vi.hoisted(() => ({
  groups: [] as {
    type: string;
    target_id: string;
    role: string;
    include_folder_descendants?: boolean;
  }[],
}));
vi.mock('@colanode/server/data/database', () => ({ database: db }));
// The ordinary server suite also loads setup-env.ts; this fixture owns its
// disposable SQL engine and never opens the suite's shared Redis connection.
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: { chat: { enabled: false } },
}));
vi.mock('@colanode/server/lib/nodes', () => ({
  mapNode: (r: { attributes: Record<string, unknown>; id: string }) => ({
    ...r.attributes,
    id: r.id,
  }),
}));
vi.mock('@colanode/server/lib/groups', () => ({
  getUserGroupGrants: async () => state.groups,
  strongestRole: (a: string | undefined, b: string) => a ?? b,
}));
const pg = new PGlite();
const client = {
  async query(text: string, values: unknown[] = []) {
    const r = values.length
      ? await pg.query(text, values)
      : (await pg.exec(text)).at(-1)!;
    return {
      rows: r.rows,
      rowCount: r.affectedRows,
      command: text.split(' ')[0],
    };
  },
  on() {},
  removeListener() {},
  release() {},
};
const db = new Kysely<DatabaseSchema>({
  dialect: new PostgresDialect({
    pool: {
      connect: async () => client,
      end: async () => pg.close(),
    } as unknown as Pool,
  }),
});
const { searchSource } = await import('@colanode/server/lib/source-search');
const { readBodySnapshot } = await import('@colanode/server/lib/body-reads');
const { indexedBodySearchQuery } =
  await import('@colanode/server/lib/body-search');
const { createBodySearchFunctions } =
  await import('@colanode/server/data/migrations/00037-create-body-search-functions');
const { indexSourceBindings } =
  await import('@colanode/server/data/migrations/00056-index-source-bindings');
const id = 'a'.repeat(32),
  url = 'https://notion.so/' + id;
const workspace = {
  id: 'w',
  user: { id: 'u', accountId: 'a' },
} as WorkspaceContext;
async function node(
  id: string,
  type: string,
  parent: string | null,
  root: string,
  attributes: Record<string, unknown> = {}
) {
  await sql`insert into nodes values(${id},'w',${parent},${root},${type},${JSON.stringify({ type, name: id, parentId: parent, ...attributes })}::jsonb)`.execute(
    db
  );
}
beforeAll(async () => {
  await pg.exec(
    `create table accounts(id text primary key,status int);create table workspaces(id text primary key,status int);create table users(id text,account_id text,workspace_id text,status int,role text);create table nodes(id text primary key,workspace_id text,parent_id text,root_id text,type text,attributes jsonb);create table page_shares(page_id text,viewer_id text,include_folder_descendants boolean not null default false);create table notion_migration_runs(id text primary key,workspace_id text,database_id text,kind text);create table notion_migration_entries(run_id text,kind text,state text,source_id text,destination_id text);insert into accounts values('a',1);insert into workspaces values('w',1);insert into users values('u','a','w',1,'guest');`
  );
  await node('root', 'space', null, 'root', { collaborators: { u: 'admin' } });
  await node('page', 'page', 'root', 'root', { metadata: { 'notion.id': id } });
  await node('db', 'database', 'page', 'root', {
    metadata: { 'notion.url': 'https://www.notion.so/' + id },
  });
  await node('row', 'record', 'db', 'root', { databaseId: 'db' });
  await pg.exec(
    `insert into notion_migration_runs values('run','w','db','zip');insert into notion_migration_entries values('run','zip-binding','confirmed','${id}','row');`
  );
  await node('hiddenroot', 'space', null, 'hiddenroot', { collaborators: {} });
  await node('hidden', 'page', 'hiddenroot', 'hiddenroot', {
    metadata: { 'notion.id': id },
  });
  await node('badrow', 'record', 'db', 'root', {
    databaseId: 'other',
    metadata: { 'notion.id': id },
  });
  await node('conflict', 'page', 'root', 'root', {
    metadata: {
      'notion.id': id,
      'notion.url': 'https://notion.so/' + 'b'.repeat(32),
    },
  });
});
afterAll(() => db.destroy());
it('holds conflicting confirmed IDs even when metadata matches; ignores pending/deleted mappings and broken ancestry', async () => {
  await sql`update nodes set attributes=jsonb_set(attributes,'{collaborators}',${JSON.stringify({ u: 'admin' })}::jsonb) where id='root'`.execute(
    db
  );
  await sql`insert into notion_migration_entries values('run','zip-binding','confirmed',${'b'.repeat(32)},'row'),('run','zip-binding','pending',${id},'hidden'),('run','zip-binding','confirmed',${id},'deleted')`.execute(
    db
  );
  await sql`update nodes set attributes=attributes||${JSON.stringify({ metadata: { 'notion.id': id } })}::jsonb where id='row'`.execute(
    db
  );
  await node('wrongroot', 'page', 'hiddenroot', 'root', {
    metadata: { 'notion.id': id },
  });
  await node('channel', 'channel', 'root', 'root');
  await node('chat-page', 'page', 'channel', 'root', {
    metadata: { 'notion.id': id },
  });
  expect(
    (await searchSource(workspace, { url }))?.results.map((x) => x.id)
  ).toEqual(['db', 'page']);
  await sql`delete from notion_migration_entries where source_id=${'b'.repeat(32)}`.execute(
    db
  );
});
it('creates source/destination partial indexes for old logs without changing content', async () => {
  await indexSourceBindings.up(db);
  const indexes = await pg.query<{ indexname: string }>(
    "select indexname from pg_indexes where tablename='notion_migration_entries'"
  );
  expect(indexes.rows.map((x) => x.indexname)).toContain(
    'notion_zip_source_lookup'
  );
  expect(indexes.rows.map((x) => x.indexname)).toContain(
    'notion_zip_destination_lookup'
  );
  await indexSourceBindings.down!(db);
});
it('finds exact metadata and verified legacy duplicates with candidate ACLs; makes no outbound request', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const r = await searchSource(workspace, { url });
  expect(r?.results.map((x) => x.id)).toEqual(['db', 'page', 'row']);
  expect(r?.results.every((x) => x.mode === 'normal')).toBe(true);
  expect(JSON.stringify(r)).not.toContain('notion.url');
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockRestore();
});
it('shares Page/DB/record and returns usable shared contexts, then denies after revocation', async () => {
  await sql`update nodes set attributes=jsonb_set(attributes,'{collaborators}','{}') where id='root'`.execute(
    db
  );
  await sql`insert into page_shares values('page','u')`.execute(db);
  const r = await searchSource(workspace, { url });
  expect(r?.results.map((x) => [x.id, x.mode, x.pageId, x.databaseId])).toEqual(
    [
      ['db', 'shared', 'page', null],
      ['page', 'shared', 'page', null],
      ['row', 'shared', 'page', 'db'],
    ]
  );
  await sql`delete from page_shares`.execute(db);
  expect((await searchSource(workspace, { url }))?.results).toEqual([]);
  state.groups = [{ type: 'page', target_id: 'page', role: 'viewer' }];
  expect((await searchSource(workspace, { url }))?.results).toHaveLength(3);
  state.groups = [];
});
it('rejects revoked members/accounts, foreign workspace and missing IDs', async () => {
  expect(
    await searchSource(workspace, { url: 'https://example.com/' + id })
  ).toBeNull();
  expect(
    (await searchSource({ ...workspace, id: 'foreign' }, { url }))?.results
  ).toEqual([]);
  await sql`update users set status=3`.execute(db);
  expect((await searchSource(workspace, { url }))?.results).toEqual([]);
  await sql`update users set status=1`.execute(db);
  await sql`update accounts set status=0`.execute(db);
  expect((await searchSource(workspace, { url }))?.results).toEqual([]);
  await sql`update accounts set status=1`.execute(db);
});
it('uses partial indexes over 12000 unrelated imported nodes and old bindings', async () => {
  await pg.exec(
    `insert into nodes select 'fill'||g,'w','root','root','page',jsonb_build_object('type','page','metadata',jsonb_build_object('notion.id',md5(g::text))) from generate_series(1,12000) g; insert into notion_migration_entries select 'run','zip-binding','confirmed',md5(g::text),'fill'||g from generate_series(1,12000) g; create index nodes_metadata_idx on nodes using gin ((attributes->'metadata') jsonb_path_ops) where attributes ? 'metadata'; analyze nodes; analyze notion_migration_entries;`
  );
  await indexSourceBindings.up(db);
  await pg.exec('analyze notion_migration_entries');
  const original = client.query;
  let captured: { text: string; values: unknown[] } | undefined;
  client.query = async (text, values = []) => {
    if (text.includes('with candidates as materialized'))
      captured = { text, values };
    return original(text, values);
  };
  try {
    await searchSource(workspace, { url });
  } finally {
    client.query = original;
  }
  expect(captured).toBeDefined();
  const explain = await pg.query(
    'explain (analyze,format json) ' + captured!.text,
    captured!.values
  );
  const plan = JSON.stringify(explain.rows);
  expect(plan).toContain('nodes_metadata_idx');
  expect(plan).toContain('notion_zip_source_lookup');
  console.log(
    '12000-node source-search EXPLAIN index use PASS',
    plan.match(/"Execution Time":\s*[\d.]+/)?.[0]
  );
});

it('paginates authorized duplicate imports once each and denies an altered record parent', async () => {
  await sql`update nodes set attributes=jsonb_set(attributes,'{collaborators}',${JSON.stringify({ u: 'admin' })}::jsonb) where id='root'`.execute(
    db
  );
  const otherSource = 'e'.repeat(32);
  for (let i = 0; i < 28; i++) {
    await node(
      'duplicate' + String(i).padStart(2, '0'),
      'page',
      'root',
      'root',
      { metadata: { 'notion.id': otherSource } }
    );
  }
  const first = await searchSource(workspace, {
    url: 'https://notion.so/' + otherSource,
  });
  expect(first?.results).toHaveLength(25);
  expect(first?.nextCursor).toBe('duplicate24');
  const second = await searchSource(workspace, {
    url: 'https://notion.so/' + otherSource,
    after: first!.nextCursor!,
  });
  expect(second?.results.map((r) => r.id)).toEqual([
    'duplicate25',
    'duplicate26',
    'duplicate27',
  ]);
  expect(second?.nextCursor).toBeNull();
  await sql`update nodes set parent_id='page' where id='row'`.execute(db);
  expect(
    (await searchSource(workspace, { url }))?.results.map((r) => r.id)
  ).not.toContain('row');
});

it('shares folder descendants in searches and online snapshots only with a live page opt-in', async () => {
  await pg.exec(`
    create table public.documents(id text primary key,workspace_id text,revision text,content jsonb);
    create table public.body_search_documents(id text primary key,workspace_id text,grams text[]);
    create table public.node_paths(ancestor_id text,descendant_id text);
    create table public.node_archives(node_id text primary key,archived_at timestamptz);
  `);
  await createBodySearchFunctions.up(db);
  const sourceId = 'f'.repeat(32);
  const metadata = { 'notion.id': sourceId };
  await node('share-root', 'page', 'hiddenroot', 'hiddenroot');
  await node('folder-one', 'folder', 'share-root', 'hiddenroot');
  await node('folder-two', 'folder', 'folder-one', 'hiddenroot');
  await node('nested-page', 'page', 'folder-two', 'hiddenroot', { metadata });
  await node('nested-db', 'database', 'nested-page', 'hiddenroot', {
    metadata,
  });
  await node('nested-record', 'record', 'nested-db', 'hiddenroot', {
    databaseId: 'nested-db',
    metadata,
  });
  await node('unrelated-page', 'page', 'hiddenroot', 'hiddenroot', {
    metadata,
  });
  await node('wrong-space-page', 'page', 'folder-two', 'root', { metadata });

  for (const pageId of [
    'nested-page',
    'nested-record',
    'unrelated-page',
    'wrong-space-page',
  ]) {
    const content = JSON.stringify({
      type: 'rich_text',
      blocks: {
        line: {
          id: 'line',
          parentId: pageId,
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text: 'folder fixture' }],
        },
      },
    });
    await sql`insert into public.documents values(${pageId},'w','4',${content}::jsonb)`.execute(
      db
    );
    await sql`insert into public.body_search_documents select id,workspace_id,public.tsuzunowa_body_search_keys(workspace_id,id,content) from public.documents where id=${pageId}`.execute(
      db
    );
  }

  const source = () =>
    searchSource(workspace, { url: 'https://notion.so/' + sourceId });
  const indexed = async (folderPageIds: string[]) =>
    (
      await indexedBodySearchQuery({
        workspaceId: 'w',
        userId: 'u',
        rootIds: [],
        groupPageIds: ['share-root'],
        folderPageIds,
        query: 'folder',
        after: null,
        limit: 10,
      }).execute(db)
    ).rows;
  await sql`insert into page_shares values('share-root','u',false)`.execute(db);
  expect((await source())?.results).toEqual([]);
  expect(await indexed([])).toEqual([]);
  expect(await readBodySnapshot(workspace, 'nested-page')).toBeNull();

  await sql`update page_shares set include_folder_descendants=true where page_id='share-root'`.execute(
    db
  );
  expect((await source())?.results.map(({ id, mode }) => [id, mode])).toEqual([
    ['nested-page', 'shared'],
  ]);
  expect(await indexed(['share-root'])).toEqual([
    expect.objectContaining({ id: 'nested-page', folderShareOnly: true }),
  ]);
  expect(await readBodySnapshot(workspace, 'nested-page')).toMatchObject({
    mode: 'shared',
    folderShareOnly: true,
    offlineAllowed: false,
    state: null,
  });
  expect(await readBodySnapshot(workspace, 'nested-record')).toBeNull();
  expect(await readBodySnapshot(workspace, 'wrong-space-page')).toBeNull();

  await sql`insert into page_shares values('nested-page','u',false)`.execute(
    db
  );
  expect(await readBodySnapshot(workspace, 'nested-page')).toMatchObject({
    mode: 'shared',
    offlineAllowed: true,
  });
  expect(await readBodySnapshot(workspace, 'nested-page')).not.toHaveProperty(
    'folderShareOnly'
  );
  await sql`delete from page_shares where page_id in ('share-root','nested-page')`.execute(
    db
  );
  expect(await readBodySnapshot(workspace, 'nested-page')).toBeNull();

  state.groups = [
    {
      type: 'page',
      target_id: 'share-root',
      role: 'editor',
      include_folder_descendants: true,
    },
  ];
  try {
    expect((await source())?.results.map((result) => result.id)).toEqual([
      'nested-page',
    ]);
    expect(await readBodySnapshot(workspace, 'nested-page')).toMatchObject({
      folderShareOnly: true,
    });
    await sql`update nodes set parent_id='hiddenroot',attributes=jsonb_set(attributes,'{parentId}','"hiddenroot"') where id='nested-page'`.execute(
      db
    );
    expect((await source())?.results).toEqual([]);
    expect(await indexed(['share-root'])).toEqual([]);
    expect(await readBodySnapshot(workspace, 'nested-page')).toBeNull();
  } finally {
    state.groups = [];
  }
});
