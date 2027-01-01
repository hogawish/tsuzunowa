import Fastify from 'fastify';
import { validatorCompiler } from 'fastify-type-provider-zod';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  generateId,
  getNodeModel,
  IdType,
  WorkspaceStatus,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { createNodesTable } from '@colanode/server/data/migrations/00005-create-nodes-table';
import { createNodeUpdatesTable } from '@colanode/server/data/migrations/00006-create-node-updates-table';
import { createNodeTombstonesTable } from '@colanode/server/data/migrations/00009-create-node-tombstones-table';
import { createNodePathsTable } from '@colanode/server/data/migrations/00010-create-node-paths-table';
import { coordinateNodePathWrites } from '@colanode/server/data/migrations/00046-coordinate-node-path-writes';
import { createNodesMetadataIndex } from '@colanode/server/data/migrations/00052-create-nodes-metadata-index';
import { createDeletedNodes } from '@colanode/server/data/migrations/00100-create-deleted-nodes';
import {
  NodeCreateTiming,
  nodeTiming,
} from '@colanode/server/lib/node-create-timing';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { db } from '../helpers/notion-database';

const mocks = vi.hoisted(() => {
  vi.stubEnv('TSUZUNOWA_NODE_TIMING', '1');
  return { info: vi.fn(), publish: vi.fn() };
});
vi.mock('@colanode/server/data/database', async () => ({
  database: (await import('../helpers/notion-database')).db,
}));
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: { chat: { enabled: false } },
}));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ info: mocks.info, error: vi.fn() }),
}));
vi.mock('@colanode/server/lib/groups', () => ({
  getUserSpaceGroupRoles: async () => ({}),
}));
vi.mock('@colanode/server/lib/event-bus', () => ({
  eventBus: { publish: mocks.publish },
}));
vi.mock('@colanode/server/lib/storage', () => ({ storage: {} }));
vi.mock('@colanode/server/services/job-service', () => ({ jobService: {} }));
vi.mock('@colanode/server/lib/documents', () => ({}));
vi.mock('@colanode/server/lib/node-interactions', () => ({}));
vi.mock('@colanode/server/lib/node-reactions', () => ({}));

const { mutationsSyncRoute } =
  await import('@colanode/server/api/client/routes/workspaces/mutations/mutations-sync');
const app = Fastify();
const root = generateId(IdType.Space);
const workspace = generateId(IdType.Workspace);
const user = generateId(IdType.User);

beforeAll(async () => {
  await createNodesTable.up!(db);
  await createNodeUpdatesTable.up!(db);
  await createNodePathsTable.up!(db);
  await createNodeTombstonesTable.up!(db);
  await createDeletedNodes.up!(db);
  await coordinateNodePathWrites.up!(db);
  await createNodesMetadataIndex.up!(db);
  await db
    .insertInto('nodes')
    .values({
      id: root,
      root_id: root,
      workspace_id: workspace,
      created_by: user,
      created_at: new Date(),
      revision: '1',
      attributes: JSON.stringify({
        type: 'space',
        visibility: 'private',
        collaborators: { [user]: 'admin' },
      }),
    })
    .execute();
  app.setValidatorCompiler(validatorCompiler);
  app.decorateRequest('workspace');
  app.addHook('onRequest', async (request) => {
    request.workspace = {
      id: workspace,
      status: WorkspaceStatus.Active,
      user: { id: user, role: 'owner', groupRoles: {} },
    } as WorkspaceContext;
  });
  app.register(mutationsSyncRoute);
  await app.ready();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await app.close();
  await db.destroy();
});

function page(parentId: string) {
  const doc = new YDoc();
  doc.update(getNodeModel('page').attributesSchema, {
    type: 'page',
    parentId,
    name: 'private-title',
    metadata: { source: 'private-source' },
  });
  const createdAt = new Date().toISOString();
  return {
    id: generateId(IdType.Mutation),
    type: 'node.create',
    createdAt,
    data: {
      nodeId: generateId(IdType.Page),
      updateId: generateId(IdType.Update),
      createdAt,
      data: doc.getEncodedState(),
    },
  };
}

it('keeps ordered results and writes only once when the successful suffix is replayed', async () => {
  const first = page(root);
  const last = page(root);
  const post = async (mutations: ReturnType<typeof page>[]) => {
    const res = await app.inject({
      method: 'POST',
      url: '/',
      payload: { mutations },
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().results;
  };
  const denied = page(generateId(IdType.Page));
  expect(await post([first, denied, last])).toEqual([
    { id: first.id, status: 201 },
    { id: denied.id, status: 404 },
    { id: last.id, status: 201 },
  ]);
  const replay = page(root);
  replay.data.nodeId = last.data.nodeId;
  expect(await post([replay])).toEqual([{ id: replay.id, status: 200 }]);
  expect(
    await db.selectFrom('node_updates').select('id').execute()
  ).toHaveLength(2);
  expect(mocks.publish).toHaveBeenCalledTimes(2);
  const saved = await db
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', last.data.nodeId)
    .executeTakeFirstOrThrow();
  expect(saved.attributes).toMatchObject({
    metadata: { source: 'private-source' },
  });
  expect(mocks.info).toHaveBeenCalledTimes(2);
  const [summary, resumed] = mocks.info.mock.calls.map(([entry]) => entry);
  expect(summary).toMatchObject({
    event: 'node-create-timing',
    attempted: 3,
    created: 2,
    existing: 0,
    stages: {
      groupRoles: { count: 1 },
      existing: { count: 3 },
      writePolicy: { count: 2 },
      ancestors: { count: 3 },
      insertUpdate: { count: 2 },
      insertNode: { count: 2 },
      publish: { count: 2 },
      acquire: { count: 11 },
      commit: { count: 2 },
    },
  });
  expect(resumed).toMatchObject({
    attempted: 1,
    created: 0,
    existing: 1,
    stages: { acquire: { count: 1 } },
  });
  expect(resumed.stages.commit).toBeUndefined();
  for (const value of [
    workspace,
    user,
    root,
    first.id,
    first.data.nodeId,
    first.data.data,
    'private-title',
    'private-source',
  ]) {
    expect(JSON.stringify(summary)).not.toContain(value);
  }
});

it('isolates overlapping collectors and does not count a rollback as a commit', async () => {
  const a = new NodeCreateTiming();
  const b = new NodeCreateTiming();
  const query = () => db.selectFrom('nodes').select('id').execute();
  await Promise.all([
    nodeTiming.run(a, async () => {
      await query();
      await query();
    }),
    nodeTiming.run(b, query),
  ]);
  await expect(
    nodeTiming.run(a, () =>
      db.transaction().execute(async () => {
        throw new Error('rollback');
      })
    )
  ).rejects.toThrow('rollback');
  await query();
  expect(a.stages.acquire?.count).toBe(3);
  expect(b.stages.acquire?.count).toBe(1);
  expect(a.stages.commit).toBeUndefined();
  expect(nodeTiming.getStore()).toBeUndefined();
});
