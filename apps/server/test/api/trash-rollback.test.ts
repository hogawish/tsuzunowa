import { Migrator, sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { generateId, IdType, type NodeAttributes } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { databaseMigrations } from '@colanode/server/data/migrations';
import { nodeCleanScanHandler } from '@colanode/server/jobs/node-clean-scan';
import { config } from '@colanode/server/lib/config';
import { restoreDeletedNode } from '@colanode/server/lib/deleted-node-restore';
import {
  createNode,
  deleteNodeFromMutation,
  fetchNode,
} from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import {
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

// The schema goes back and forth here, so this has a database of its own.
await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.POSTGRES_URL!);
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  await client.query('DROP DATABASE IF EXISTS trash_rollback');
  await client.query('CREATE DATABASE trash_rollback');
  await client.end();
  url.pathname = '/trash_rollback';
  process.env.POSTGRES_URL = url.href;
});

const migrator = new Migrator({
  db: database,
  provider: { getMigrations: async () => databaseMigrations },
});
const names = Object.keys(databaseMigrations).sort();
const previous = names[names.indexOf('00100_create_deleted_nodes') - 1]!;

beforeAll(async () => {
  config.trash.days = 30;
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  expect((await migrator.migrateToLatest()).error).toBeUndefined();
}, 60_000);
afterAll(() => {
  config.trash.days = 0;
});

it('goes back only once nothing is left in the trash', async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const { device } = await createDevice({ accountId: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const add = async (type: IdType, attributes: object, root?: string) => {
    const nodeId = generateId(type);
    const created = await createNode({
      nodeId,
      rootId: root ?? nodeId,
      workspaceId: workspace.id,
      userId: user.id,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBe(true);
    return nodeId;
  };
  const rootId = await add(IdType.Space, {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: { [user.id]: 'admin' },
  });
  const page = (name: string) =>
    add(IdType.Page, { type: 'page', name, parentId: rootId }, rootId);
  const wanted = await page('Wanted');
  const unwanted = await page('Unwanted');
  const remove = (nodeId: string) =>
    deleteNodeFromMutation(
      {
        id: workspace.id,
        status: workspace.status,
        user: { id: user.id, accountId: account.id, role: 'owner' },
      } as Parameters<typeof deleteNodeFromMutation>[0],
      { nodeId, rootId, deletedAt: new Date().toISOString() }
    );
  await remove(wanted);
  await remove(unwanted);

  const refused = await migrator.migrateTo(previous);
  expect(String(refused.error)).toContain('2 left');
  expect(
    await restoreDeletedNode(
      workspace.id,
      { id: account.id, deviceId: device.id },
      wanted
    )
  ).toEqual({ status: 'restored', movedTo: null });
  await sql`UPDATE node_deletions SET deleted_at = now() - interval '31 days'
    WHERE node_id = ${unwanted}`.execute(database);
  await nodeCleanScanHandler({ type: 'node.clean.scan' });

  expect((await migrator.migrateTo(previous)).error).toBeUndefined();
  expect(await fetchNode(wanted)).not.toBeNull();
  expect((await migrator.migrateToLatest()).error).toBeUndefined();
  await remove(wanted);
  expect(await fetchNode(wanted)).toBeNull();
}, 60_000);
