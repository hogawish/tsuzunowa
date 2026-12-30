import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';

import { Kysely, Migrator, SqliteDialect } from 'kysely';
import { expect, it } from 'vitest';

import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace/schema';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  generateId,
  getNodeModel,
  IdType,
  pageAttributesSchema,
} from '@colanode/core';
import type { RecordAttributes, SyncNodeUpdateData } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';

const rootId = generateId(IdType.Space);

function update(index: number): SyncNodeUpdateData {
  const doc = new YDoc();
  doc.update(pageAttributesSchema, {
    type: 'page',
    parentId: rootId,
    name: `Page ${index}`,
  });
  return {
    id: generateId(IdType.Update),
    nodeId: generateId(IdType.Page),
    rootId,
    workspaceId: 'workspace',
    createdBy: 'owner',
    createdAt: '2026-12-22T00:00:00.000Z',
    revision: String(index + 1),
    hasDocument: index % 2 === 0,
    data: encodeState(doc.getState()),
    mergedUpdates: null,
  };
}

async function fixture(path: string, fetchesNodeStates: boolean) {
  const { DatabaseSync } = createRequire(import.meta.url)(
    'node:sqlite'
  ) as typeof import('node:sqlite');
  const sqlite = new DatabaseSync(path);
  sqlite.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL');
  let commits = 0;
  const database = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (args) => {
              const result = statement.run(...(args as SQLInputValue[]));
              if (sql.toLowerCase() === 'commit') commits++;
              return result;
            },
            all: (args) => statement.all(...(args as SQLInputValue[])),
            iterate: (args) => statement.iterate(...(args as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const migration = await new Migrator({
    db: database,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  expect(migration.error).toBeUndefined();
  const workspace = {
    database,
    workspaceId: 'workspace',
    userId: 'owner',
    accountId: 'account',
    fetchesNodeStates,
    nodeCounters: { checkCountersForCreatedNode: async () => {} },
  } as unknown as WorkspaceService;
  return {
    database,
    nodes: new NodeService(workspace),
    sqlite,
    get commits() {
      return commits;
    },
  };
}

it.each([true, false])(
  'protects pending data, replay and scope changes (on-demand states=%s)',
  async (onDemand) => {
    const { database, nodes } = await fixture(':memory:', onDemand);
    try {
      const local = update(0);
      await nodes.syncServerNodeUpdate(local);
      const queued = {
        id: generateId(IdType.Update),
        node_id: local.nodeId,
        data: new Uint8Array([1, 2, 3]),
        created_at: local.createdAt,
      };
      await database.insertInto('node_updates').values(queued).execute();
      const pending = await database
        .selectFrom('node_updates')
        .selectAll()
        .execute();
      const before = await database.selectFrom('nodes').selectAll().execute();
      const incoming = [update(1), update(2), update(3)];
      let checks = 0;
      expect(
        await nodes.trySyncServerNodeCreateBatch(incoming, () => ++checks < 5)
      ).toBe(0);
      expect(await database.selectFrom('nodes').selectAll().execute()).toEqual(
        before
      );
      expect(
        await nodes.trySyncServerNodeCreateBatch(
          [local, ...incoming],
          () => true
        )
      ).toBe(0);
      expect(
        await nodes.trySyncServerNodeCreateBatch(incoming, () => true)
      ).toBe(3);
      expect(
        await nodes.trySyncServerNodeCreateBatch(incoming, () => true)
      ).toBe(0);
      expect(
        await database.selectFrom('node_updates').selectAll().execute()
      ).toEqual(pending);
      expect(
        await database
          .selectFrom('nodes')
          .selectAll()
          .where('id', '=', local.nodeId)
          .execute()
      ).toEqual(before);
      const states = await database
        .selectFrom('node_states')
        .selectAll()
        .execute();
      expect(states.length).toBe(onDemand ? 0 : 4);
    } finally {
      await database.destroy();
    }
  }
);

it('reduces durable commits on a file-backed SQLite database without changing its contents', async () => {
  const count = Number(process.env.TSUZUNOWA_SYNC_BENCH_ROWS ?? 256);
  const updates = Array.from({ length: count }, (_, index) => update(index));
  const path = mkdtempSync(join(tmpdir(), 'tsuzunowa-node-sync-'));
  const baseline = await fixture(join(path, 'baseline.db'), false);
  const batched = await fixture(join(path, 'batched.db'), false);
  try {
    const startCommits = baseline.commits;
    let start = performance.now();
    for (const item of updates) await baseline.nodes.syncServerNodeUpdate(item);
    const baselineMs = performance.now() - start;
    const baselineCommits = baseline.commits - startCommits;
    const batchStart = batched.commits;
    start = performance.now();
    for (let index = 0; index < updates.length; ) {
      const applied = await batched.nodes.trySyncServerNodeCreateBatch(
        updates.slice(index, index + 16),
        () => true
      );
      if (!applied) await batched.nodes.syncServerNodeUpdate(updates[index]!);
      index += applied || 1;
    }
    const batchedMs = performance.now() - start;
    const batchCommits = batched.commits - batchStart;
    expect(baselineCommits).toBe(count);
    expect(batchCommits).toBe(Math.ceil(count / 16));
    for (const table of [
      'nodes',
      'node_states',
      'node_references',
      'node_updates',
    ] as const) {
      const sort = (rows: unknown[]) =>
        rows.map((row) => JSON.stringify(row)).sort();
      expect(
        sort(await batched.database.selectFrom(table).selectAll().execute())
      ).toEqual(
        sort(await baseline.database.selectFrom(table).selectAll().execute())
      );
    }
    for (const db of [baseline, batched]) {
      expect(db.sqlite.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe(
        'delete'
      );
      expect(db.sqlite.prepare('PRAGMA synchronous').get()?.synchronous).toBe(
        2
      );
    }
    console.info(
      JSON.stringify({
        rows: count,
        baselineMs,
        batchedMs,
        baselineCommits,
        batchCommits,
      })
    );
  } finally {
    await baseline.database.destroy();
    await batched.database.destroy();
    rmSync(join(path, 'baseline.db'), { force: true });
    rmSync(join(path, 'batched.db'), { force: true });
    rmdirSync(path);
  }
}, 120_000);

const databaseId = generateId(IdType.Database);
const fieldId = generateId(IdType.Field);
const recordSchema = getNodeModel('record').attributesSchema;

/** A row, and the update that gives it another value. */
const row = (index: number) => {
  const nodeId = generateId(IdType.Record);
  const doc = new YDoc();
  const write = (value: string, revision: number): SyncNodeUpdateData => {
    const attributes = {
      type: 'record',
      parentId: databaseId,
      databaseId,
      name: `Row ${index}`,
      fields: { [fieldId]: { type: 'text', value } },
    };
    return {
      ...update(revision),
      nodeId,
      data: encodeState(doc.update(recordSchema, attributes)!),
    };
  };
  return { first: write('before', index), second: write('after', 500 + index) };
};
const contents = async (database: Kysely<WorkspaceDatabaseSchema>) => ({
  nodes: await database.selectFrom('nodes').selectAll().orderBy('id').execute(),
  states: await database
    .selectFrom('node_states')
    .selectAll()
    .orderBy('id')
    .execute(),
  pending: await database.selectFrom('node_updates').selectAll().execute(),
});

it('writes changes to many rows as one by one, also over unsent edits', async () => {
  const rows = Array.from({ length: 48 }, (_, index) => row(index));
  const single = await fixture(':memory:', false);
  const batched = await fixture(':memory:', false);
  try {
    // Another cell of the first row was edited here and is not sent yet.
    const edited = new YDoc(rows[0]!.first.data);
    const local = edited.update(recordSchema, {
      ...edited.getObject<RecordAttributes>(),
      name: 'Renamed here',
    })!;
    const pending = {
      id: generateId(IdType.Update),
      node_id: rows[0]!.first.nodeId,
      data: local,
      created_at: rows[0]!.first.createdAt,
    };
    for (const { database, nodes } of [single, batched]) {
      for (const { first } of rows) await nodes.syncServerNodeUpdate(first);
      await database.insertInto('node_updates').values(pending).execute();
    }
    const changes = rows.map(({ second }) => second);
    for (const change of changes)
      await single.nodes.syncServerNodeUpdate(change);
    const before = batched.commits;
    for (let index = 0; index < changes.length; index += 16)
      expect(
        await batched.nodes.trySyncServerNodeUpdateBatch(
          changes.slice(index, index + 16),
          () => true
        )
      ).toBe(16);
    expect(batched.commits - before).toBe(3);
    const result = await contents(batched.database);
    expect(result).toEqual(await contents(single.database));
    expect(result.pending).toHaveLength(1);
    const first = result.nodes.find(({ id }) => id === pending.node_id)!;
    expect(JSON.parse(first.attributes)).toMatchObject({
      name: 'Renamed here',
      fields: { [fieldId]: { value: 'after' } },
    });
  } finally {
    await single.database.destroy();
    await batched.database.destroy();
  }
});

it('leaves everything but plain changes to rows held here to the usual path', async () => {
  const { database, nodes } = await fixture(':memory:', false);
  try {
    const [a, b, c, unknown] = [row(0), row(1), row(2), row(3)];
    for (const { first } of [a, b, c]) await nodes.syncServerNodeUpdate(first);
    const batch = (...items: SyncNodeUpdateData[]) =>
      nodes.trySyncServerNodeUpdateBatch(items, () => true);
    const before = await contents(database);
    expect(await batch(unknown.second, a.second)).toBe(0);
    expect(await batch(a.first, b.first)).toBe(0);
    expect(await batch(a.second, a.second)).toBe(0);
    expect(await batch(update(9), a.second, b.second)).toBe(0);
    // The scope changes while the batch is being written.
    let checks = 0;
    expect(
      await nodes.trySyncServerNodeUpdateBatch(
        [a.second, b.second],
        () => ++checks < 3
      )
    ).toBe(0);
    expect(await contents(database)).toEqual(before);
    expect(await batch(a.second, b.second, unknown.second, c.second)).toBe(2);
  } finally {
    await database.destroy();
  }
});
