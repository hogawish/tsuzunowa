import { createHash } from 'node:crypto';

import { afterAll, expect, it } from 'vitest';

import {
  formatNodeCheck,
  generateId,
  IdType,
  nodeCheckListLimit,
  type NodeAttributes,
  type NodeCheckInput,
  type NodeCheckOutput,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { updateNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createFileNode,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

type Held = { id: string; revision: string };

const hash = (nodes: Held[]) =>
  createHash('sha256').update(formatNodeCheck(nodes)).digest('hex');

const fixture = async () => {
  const account = await createAccount();
  const outsideAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  await createUser({
    workspaceId: workspace.id,
    account: outsideAccount,
    role: 'collaborator',
  });
  const headers = buildAuthHeader(
    (await createDevice({ accountId: account.id })).token
  );
  const outsideHeaders = buildAuthHeader(
    (await createDevice({ accountId: outsideAccount.id })).token
  );
  const scope = { workspaceId: workspace.id, userId: owner.id };
  const rootId = await createSpaceNode(scope);
  const pages: string[] = [];
  for (let index = 0; index < 5; index++)
    pages.push(await createPageNode({ ...scope, parentId: rootId, rootId }));

  const ask = (input: Omit<NodeCheckInput, 'rootId'>, as = headers) =>
    app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/node-check`,
      headers: as,
      payload: { rootId, ...input },
    });
  const check = async (input: Omit<NodeCheckInput, 'rootId'>) => {
    const response = await ask(input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<NodeCheckOutput>();
  };
  /** What the stream has sent of the space, in the order of the ids. */
  const readSent = async (): Promise<Held[]> => {
    const rows = await database
      .selectFrom('node_updates')
      .select(['node_id', 'revision'])
      .where('root_id', '=', rootId)
      .orderBy('revision')
      .execute();
    const last = new Map(rows.map((row) => [row.node_id, row.revision]));
    return [...last]
      .map(([id, revision]) => ({ id, revision: String(revision) }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  };
  return { scope, rootId, pages, outsideHeaders, ask, check, readSent };
};

const pair = ({ id, revision }: Held) => [id, revision];

it('lists nothing where a device holds what was sent', async () => {
  const { check, readSent } = await fixture();
  const held = await readSent();
  const half = held[3]!.id;
  expect(
    await check({
      ranges: [
        { from: '', hash: hash(held.slice(0, 3)) },
        { from: half, hash: hash(held.slice(3)) },
      ],
    })
  ).toEqual({ nodes: [], next: null });
  expect(
    await check({
      ranges: [{ from: '', hash: hash(held.slice(0, 3)) }],
      until: half,
    })
  ).toEqual({ nodes: [], next: null });
});

it('lists the part in which a node is missing or behind', async () => {
  const { check, readSent, pages, scope } = await fixture();
  const before = await readSent();
  const split = before[3]!.id;
  const ranges = (nodes: Held[]) => [
    { from: '', hash: hash(nodes.filter(({ id }) => id < split)) },
    { from: split, hash: hash(nodes.filter(({ id }) => id >= split)) },
  ];
  const missing = before.filter((_, index) => index !== 4);
  expect(await check({ ranges: ranges(missing) })).toEqual({
    nodes: before.slice(3).map(pair),
    next: null,
  });

  await updateNode({
    ...scope,
    nodeId: pages[0]!,
    updater: (attributes) =>
      ({ ...attributes, name: 'Changed' }) as NodeAttributes,
  });
  const after = await readSent();
  const { nodes } = await check({ ranges: ranges(before) });
  expect(nodes).toContainEqual(pair(after.find(({ id }) => id === pages[0])!));
});

it('lists a limited number of parts and says where to go on', async () => {
  const { check } = await fixture();
  const ranges = Array.from({ length: nodeCheckListLimit + 5 }, (_, index) => ({
    from: index === 0 ? '' : String(index).padStart(5, '0'),
    hash: '0'.repeat(64),
  }));
  expect(await check({ ranges })).toMatchObject({ next: nodeCheckListLimit });
});

it('leaves out the files a device leaves out', async () => {
  const { check, readSent, scope, rootId, pages } = await fixture();
  const file = () =>
    createFileNode({ ...scope, parentId: pages[0]!, rootId, size: 1 });
  const early = await file();
  const filesAfter = (await readSent()).find(({ id }) => id === early)!
    .revision;
  await file();
  const held = (await readSent()).filter(({ id }) => id !== early);
  expect(
    await check({ filesAfter, ranges: [{ from: '', hash: hash(held) }] })
  ).toEqual({ nodes: [], next: null });
});

it('answers only for a space that the person may read', async () => {
  const { ask, outsideHeaders } = await fixture();
  const input = { ranges: [{ from: '', hash: '0'.repeat(64) }] };
  expect((await ask(input, outsideHeaders)).statusCode).toBe(403);
  const unknown = { ...input, rootId: generateId(IdType.Space) };
  expect((await ask(unknown)).statusCode).toBe(403);
});
