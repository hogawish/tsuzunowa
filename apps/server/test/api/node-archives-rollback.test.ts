import { Migrator } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { generateId, IdType, type NodeAttributes } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { databaseMigrations } from '@colanode/server/data/migrations';
import { createNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';
import { NodeArchivesSynchronizer } from '@colanode/server/synchronizers/node-archives';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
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
  await client.query('DROP DATABASE IF EXISTS node_archives_rollback');
  await client.query('CREATE DATABASE node_archives_rollback');
  await client.end();
  url.pathname = '/node_archives_rollback';
  process.env.POSTGRES_URL = url.href;
});

const migrator = new Migrator({
  db: database,
  provider: { getMigrations: async () => databaseMigrations },
});
const apply = async () => {
  const { error } = await migrator.migrateToLatest();
  expect(error).toBeUndefined();
};
const rollBack = () =>
  migrator.migrateTo('00086_create_server_browser_storage');

const app = buildTestApp();
beforeAll(async () => {
  await apply();
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await app.ready();
}, 60_000);
afterAll(() => app.close());

it('keeps devices in step when it is rolled back and applied again', async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const admin = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const { device, token } = await createDevice({ accountId: account.id });
  const add = async (type: IdType, attributes: object, root?: string) => {
    const nodeId = generateId(type);
    const created = await createNode({
      nodeId,
      rootId: root ?? nodeId,
      workspaceId: workspace.id,
      userId: admin.id,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBe(true);
    return nodeId;
  };
  const rootId = await add(IdType.Space, {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: { [admin.id]: 'admin' },
  });
  const page = (parentId: string, name: string) =>
    add(IdType.Page, { type: 'page', name, parentId }, rootId);
  const tops: string[] = [];
  const children: string[] = [];
  for (const name of ['One', 'Two', 'Three']) {
    tops.push(await page(rootId, name));
    children.push(await page(tops.at(-1)!, `Inside ${name}`));
  }
  const second = tops[1]!;

  const archive = async (nodeId: string, archived: boolean) => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/node-archives/apply`,
      headers: buildAuthHeader(token),
      payload: { nodeId, archived },
    });
    expect(response.json(), response.body).toEqual({ status: 'applied' });
  };

  /** Keeps its cursors and what it was told, as the data of a device does. */
  const createReader = () => {
    const user = {
      userId: admin.id,
      workspaceId: workspace.id,
      accountId: account.id,
      deviceId: device.id,
    };
    const cursors = { archives: '0', nodes: '0' };
    const archived = new Set<string>();
    return {
      archived,
      cursors,
      /** Returns the nodes it received. */
      sync: async () => {
        for (;;) {
          const output = await new NodeArchivesSynchronizer(
            'archives',
            user,
            { type: 'node.archives', rootId },
            cursors.archives
          ).fetchData();
          if (!output) break;
          for (const { data, cursor } of output.items) {
            if (data.archivedAt) archived.add(data.nodeId);
            else archived.delete(data.nodeId);
            cursors.archives = cursor;
          }
        }
        const received = new Set<string>();
        for (;;) {
          const output = await new NodeUpdatesSynchronizer(
            'nodes',
            user,
            { type: 'node.updates', rootId, archives: true },
            cursors.nodes
          ).fetchData();
          if (!output) return received;
          for (const { data, cursor } of output.items) {
            received.add(data.nodeId);
            cursors.nodes = cursor;
          }
        }
      },
    };
  };
  const existing = createReader();
  await existing.sync();

  for (let round = 0; round < 3; round++) {
    const away = createReader();
    for (const id of tops) await archive(id, true);
    await existing.sync();
    await away.sync();
    expect(away.archived).toEqual(new Set(tops));

    // Devices have left out what is inside, so it has to come back first.
    const refused = await rollBack();
    expect(String(refused.error)).toContain('3 left');
    for (const id of tops) await archive(id, false);
    expect(await existing.sync()).toEqual(new Set(children));
    expect(existing.archived).toEqual(new Set());
    const before = BigInt(existing.cursors.archives);

    expect((await rollBack()).error).toBeUndefined();
    await page(rootId, `Added in the version before, ${round}`);
    await apply();

    // Written before any device connects again.
    await archive(second, true);
    await existing.sync();
    expect(existing.archived).toEqual(new Set([second]));
    expect(BigInt(existing.cursors.archives)).toBeGreaterThan(before);
    await away.sync();
    expect(away.archived).toEqual(new Set([second]));
    const fresh = createReader();
    await fresh.sync();
    expect(fresh.archived).toEqual(new Set([second]));

    await archive(second, false);
    for (const reader of [existing, away, fresh]) {
      expect(await reader.sync()).toEqual(new Set([children[1]]));
      expect(reader.archived).toEqual(new Set());
    }
  }
}, 60_000);
