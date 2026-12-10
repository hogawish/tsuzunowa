import { writeFile } from 'node:fs/promises';

import { Migrator, sql } from 'kysely';
import { expect, it } from 'vitest';

import { database } from '@colanode/server/data/database';
import { databaseMigrations } from '@colanode/server/data/migrations';
import {
  bodySearchIndexReady,
  indexedBodySearchQuery,
} from '@colanode/server/lib/body-search';

import { buildTestApp } from '../helpers/app';

import {
  createAccount,
  createDevice,
  buildAuthHeader,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const report = process.env.BODY_SEARCH_BENCH_REPORT;

it.runIf(!!report)(
  'uses the live search query and GIN index on 80,000 existing bodies',
  async () => {
    const [account, privateAccount] = await Promise.all([
      createAccount(),
      createAccount(),
    ]);
    const workspace = await createWorkspace({ createdBy: account.id });
    const [owner, other] = await Promise.all([
      createUser({ account, workspaceId: workspace.id, role: 'owner' }),
      createUser({
        account: privateAccount,
        workspaceId: workspace.id,
        role: 'collaborator',
      }),
    ]);
    const root = await createSpaceNode({
      workspaceId: workspace.id,
      userId: owner.id,
    });
    const privateRoot = await createSpaceNode({
      workspaceId: workspace.id,
      userId: other.id,
    });

    // Only run this benchmark by itself against the disposable test database.
    const migrator = new Migrator({
      db: database,
      provider: { getMigrations: async () => databaseMigrations },
    });
    const baseline = await migrator.migrateTo('00036_create_content_reviews');
    expect(baseline.error).toBeUndefined();
    expect(await bodySearchIndexReady()).toBe(false);
    const rowCount = 80_000;
    // Keep the fixture's node-path trigger on its indexed lookup during the
    // bulk load. No planner settings are changed for the measured search.
    await database.transaction().execute(async (trx) => {
      await sql`set local enable_seqscan = off`.execute(trx);
      await sql`
    insert into public.nodes (id, root_id, workspace_id, revision, attributes, created_at, created_by)
    select id, root, ${workspace.id}, 1,
      jsonb_build_object('type', 'page', 'parentId', root, 'name', 'Synthetic ' || id),
      now(), ${owner.id}
    from (
      select 'bench-' || lpad(i::text, 5, '0') as id,
        case when i = ${rowCount} then ${privateRoot} else ${root} end as root
      from generate_series(1, ${rowCount}) i
    ) seed
  `.execute(trx);
    });
    await sql`
    insert into public.documents (id, workspace_id, revision, content, created_at, created_by)
    select n.id, n.workspace_id, 1,
      jsonb_build_object('type', 'rich_text', 'blocks', jsonb_build_object(
        'p', jsonb_build_object('type', 'paragraph', 'id', 'p', 'parentId', n.id,
          'index', 'a0', 'content', jsonb_build_array(jsonb_build_object(
            'type', 'text', 'text',
            'Routine production notes for planning and reference. 一般の制作連絡と進捗状況。' ||
            md5(n.id) || md5('second' || n.id) ||
            case when n.id in ('bench-79999', 'bench-80000')
              then ' distinctivequartz 東京駅' else '' end))))),
      now(), ${owner.id}
    from public.nodes n where n.workspace_id = ${workspace.id} and n.type = 'page'
  `.execute(database);

    const migrationStart = performance.now();
    const upgrade = await migrator.migrateToLatest();
    const migrationMs = performance.now() - migrationStart;
    expect(upgrade.error).toBeUndefined();
    expect(await bodySearchIndexReady()).toBe(false);

    const device = await createDevice({ accountId: account.id });
    const app = buildTestApp();
    const search = (q: string) =>
      app.inject({
        method: 'POST',
        url: `/client/v1/workspaces/${workspace.id}/bodies/search`,
        headers: buildAuthHeader(device.token),
        payload: { q },
      });
    try {
      expect((await search('東京')).statusCode).toBe(503);
    } finally {
      await app.close();
    }

    const buildStart = performance.now();
    await sql`
    create index concurrently documents_body_search_idx on public.documents using gin
      ((public.tsuzunowa_body_search_keys(workspace_id, id, content) collate "C"))
      where octet_length(content::text) <= 262144
  `.execute(database);
    const buildMs = performance.now() - buildStart;
    expect(await bodySearchIndexReady()).toBe(true);
    await sql`analyze public.documents, public.nodes`.execute(database);
    const stats = await sql<Record<string, unknown>>`
    select current_setting('server_version') as postgres,
      current_setting('server_encoding') as encoding,
      pg_relation_size('public.documents_body_search_idx') as index_bytes,
      (select count(*) from public.documents where workspace_id = ${workspace.id}) as document_count
  `.execute(database);
    expect(Number(stats.rows[0]?.document_count)).toBe(rowCount);

    const cases = [
      { name: 'English selective', query: 'distinctivequartz', count: 1 },
      { name: 'English absent', query: 'nonexistentamber', count: 0 },
      { name: 'CJK 3 selective', query: '東京駅', count: 1 },
      { name: 'CJK 2 selective', query: '東京', count: 1 },
      { name: 'CJK 2 absent', query: '銀河', count: 0 },
    ];
    const plans = [];
    const online = buildTestApp();
    try {
      for (const item of cases) {
        const query = indexedBodySearchQuery({
          workspaceId: workspace.id,
          userId: owner.id,
          rootIds: [root],
          groupPageIds: [],
          query: item.query,
          after: null,
          limit: 21,
        });
        const { plan, rows, elapsedMs } = await database
          .transaction()
          .execute(async (trx) => {
            await sql`set local statement_timeout = '2s'`.execute(trx);
            const start = performance.now();
            const result = await query.execute(trx);
            const elapsedMs = performance.now() - start;
            const explain = await sql<{ 'QUERY PLAN': unknown }>`
          explain (analyze, buffers, format json) ${query}
        `.execute(trx);
            return {
              plan: explain.rows[0]?.['QUERY PLAN'],
              rows: result.rows,
              elapsedMs,
            };
          });
        plans.push({
          ...item,
          ids: rows.map((row) => row.id),
          elapsedMs,
          plan,
        });
        expect(rows).toHaveLength(item.count);
        if (item.count === 1) expect(rows[0]?.id).toBe('bench-79999');
        expect(JSON.stringify(plan)).toContain('documents_body_search_idx');
      }
      const http = [];
      for (const q of [
        'distinctivequartz',
        'nonexistentamber',
        '東京駅',
        '東京',
        '銀河',
        '制作',
      ]) {
        const start = performance.now();
        const result = await online.inject({
          method: 'POST',
          url: `/client/v1/workspaces/${workspace.id}/bodies/search`,
          headers: buildAuthHeader(device.token),
          payload: { q },
        });
        http.push({
          q,
          elapsedMs: performance.now() - start,
          status: result.statusCode,
          count:
            result.statusCode === 200 ? result.json().results.length : null,
        });
      }
      expect(http.slice(0, 5).map((item) => [item.status, item.count])).toEqual(
        [
          [200, 1],
          [200, 0],
          [200, 1],
          [200, 1],
          [200, 0],
        ]
      );
      await writeFile(
        report!,
        JSON.stringify(
          { ...stats.rows[0], migrationMs, buildMs, cases: plans, http },
          null,
          2
        )
      );
    } finally {
      await online.close();
    }
  },
  600_000
);
