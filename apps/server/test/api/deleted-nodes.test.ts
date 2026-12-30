import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  MutationStatus,
  type NodeAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { fetchNode, persistNodeCreation } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';
import { NodeTombstoneSynchronizer } from '@colanode/server/synchronizers/node-tombstones';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
});

afterAll(async () => {
  vi.restoreAllMocks();
  await app.close();
});

const createFixture = async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  const { token, device } = await createDevice({ accountId: account.id });
  const spaceId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: user.id,
  });
  const send = async (mutation: object): Promise<MutationStatus> => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: { mutations: [mutation] },
    });
    expect(response.statusCode).toBe(200);
    return response.json().results[0].status;
  };
  const page = (parentId: string = spaceId): NodeAttributes => ({
    type: 'page',
    name: 'Page',
    parentId,
  });
  const remove = (nodeId: string) =>
    send({
      id: generateId(IdType.Mutation),
      createdAt: new Date().toISOString(),
      type: 'node.delete',
      data: { nodeId, rootId: spaceId, deletedAt: new Date().toISOString() },
    });
  return { account, workspace, user, device, spaceId, send, page, remove };
};

const readTombstone = (id: string) =>
  database
    .selectFrom('node_tombstones')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

describe('a creation that is sent again after the node was deleted', () => {
  it('leaves the node deleted, and tells devices about it once more', async () => {
    const f = await createFixture();
    const id = generateId(IdType.Page);
    const creation = buildCreateNodeMutation({
      nodeId: id,
      attributes: f.page(),
    });
    expect(await f.send(creation)).toBe(MutationStatus.CREATED);
    expect(await f.remove(id)).toBe(MutationStatus.OK);
    // The cleanup that follows a deletion.
    await database
      .deleteFrom('node_updates')
      .where('node_id', '=', id)
      .execute();
    const { revision } = await readTombstone(id);

    expect(await f.send(creation)).toBe(MutationStatus.OK);
    expect(await fetchNode(id)).toBeNull();

    const synchronizer = new NodeTombstoneSynchronizer(
      'tombstones',
      {
        userId: f.user.id,
        workspaceId: f.workspace.id,
        accountId: f.account.id,
        deviceId: f.device.id,
      },
      { type: 'node.tombstones', rootId: f.spaceId },
      revision
    );
    const output = await synchronizer.fetchData();
    expect(output?.items.map(({ data }) => data.id)).toEqual([id]);
  });

  it('says nothing about a node of another Workspace', async () => {
    const f = await createFixture();
    const other = await createFixture();
    const id = generateId(IdType.Page);
    await other.send(
      buildCreateNodeMutation({ nodeId: id, attributes: other.page() })
    );
    await other.remove(id);
    const { revision } = await readTombstone(id);

    expect(
      await f.send(
        buildCreateNodeMutation({ nodeId: id, attributes: f.page() })
      )
    ).toBe(MutationStatus.NOT_FOUND);
    expect(await fetchNode(id)).toBeNull();
    expect((await readTombstone(id)).revision).toBe(revision);
  });

  it('leaves the node deleted when that happens while it is being created', async () => {
    const f = await createFixture();
    const id = generateId(IdType.Page);
    let answer: Promise<MutationStatus> | undefined;
    await database.transaction().execute(async (trx) => {
      const first = await persistNodeCreation(trx, {
        nodeId: id,
        rootId: f.spaceId,
        workspaceId: f.workspace.id,
        userId: f.user.id,
        attributes: f.page(),
      });
      answer = f.send(
        buildCreateNodeMutation({ nodeId: id, attributes: f.page() })
      );
      // Until the second creation waits for the first.
      await vi.waitFor(async () => {
        const waiting = await database
          .selectFrom('pg_locks' as never)
          .select('pid' as never)
          .where('granted' as never, '=', false as never)
          .execute();
        expect(waiting.length).toBeGreaterThan(0);
      });
      await trx.deleteFrom('nodes').where('id', '=', id).execute();
      await trx
        .insertInto('node_tombstones')
        .values({
          id,
          root_id: f.spaceId,
          workspace_id: f.workspace.id,
          node_revision: first!.createdNode.revision,
          deleted_at: new Date(),
          deleted_by: f.user.id,
        })
        .execute();
    });

    expect(await answer).toBe(MutationStatus.OK);
    expect(await fetchNode(id)).toBeNull();
  });
});
