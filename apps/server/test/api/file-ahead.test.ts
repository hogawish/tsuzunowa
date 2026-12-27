import { afterAll, expect, it } from 'vitest';

import {
  FileStatus,
  generateId,
  IdType,
  type FileAheadInput,
  type FileAheadOutput,
  type NodeAttributes,
} from '@colanode/core';
import { decodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { createNode, updateNode } from '@colanode/server/lib/nodes';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

const build = async () => {
  const [ownerAccount, outsiderAccount] = [
    await createAccount(),
    await createAccount(),
  ];
  const workspace = await createWorkspace({ createdBy: ownerAccount.id });
  const owner = await createUser({
    workspaceId: workspace.id,
    account: ownerAccount,
    role: 'owner',
  });
  await createUser({
    workspaceId: workspace.id,
    account: outsiderAccount,
    role: 'collaborator',
  });
  const device = await createDevice({ accountId: ownerAccount.id });
  const headers = buildAuthHeader(device.token);
  const outsiderHeaders = buildAuthHeader(
    (await createDevice({ accountId: outsiderAccount.id })).token
  );
  const scope = { workspaceId: workspace.id, userId: owner.id };
  const space = await createSpaceNode(scope);
  const page = () =>
    createPageNode({ ...scope, parentId: space, rootId: space });
  const file = async (parentId: string, name = 'picture.png') => {
    const nodeId = generateId(IdType.File);
    const attributes: NodeAttributes = {
      type: 'file',
      parentId,
      name,
      originalName: name,
      mimeType: 'image/png',
      extension: '.png',
      subtype: 'image',
      size: 10,
      version: '1',
      status: FileStatus.Ready,
    };
    expect(
      await createNode({ nodeId, rootId: space, ...scope, attributes })
    ).toBe(true);
    return nodeId;
  };
  const rename = (nodeId: string, name: string) =>
    updateNode({
      nodeId,
      ...scope,
      updater: (attributes) => ({ ...attributes, name }) as NodeAttributes,
    });
  const url = `/client/v1/workspaces/${workspace.id}`;
  const send = (payload: object, as = headers) =>
    app.inject({
      method: 'POST',
      url: `${url}/file-ahead`,
      headers: as,
      payload,
    });
  const ask = async (payload: FileAheadInput, as = headers) => {
    const response = await send(payload, as);
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as FileAheadOutput;
  };
  const position = async () => {
    const response = await app.inject({
      method: 'GET',
      url: `${url}/file-position`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { revision: string }).revision;
  };
  const stream = async (filesAfter?: string) => {
    const output = await new NodeUpdatesSynchronizer(
      'files',
      {
        userId: owner.id,
        workspaceId: workspace.id,
        accountId: ownerAccount.id,
        deviceId: device.id,
      },
      { type: 'node.updates', rootId: space, filesAfter },
      '0'
    ).fetchData();
    return output?.items.map(({ data }) => data.nodeId) ?? [];
  };
  return {
    space,
    page,
    file,
    rename,
    send,
    ask,
    position,
    stream,
    outsiderHeaders,
  };
};
const idsOf = ({ nodes }: FileAheadOutput) => nodes.map((node) => node.id);

it('leaves files from before the position out of the sync, and nothing else', async () => {
  const f = await build();
  const page = await f.page();
  const [untouched, renamed] = [await f.file(page), await f.file(page)];
  const position = await f.position();
  const later = await f.file(page);
  await f.rename(renamed, 'renamed.png');
  const laterPage = await f.page();

  expect(await f.stream(position)).toEqual([
    f.space,
    page,
    later,
    renamed,
    laterPage,
  ]);
  // A device that does not say so is sent everything, as before.
  expect(await f.stream()).toEqual([
    f.space,
    page,
    untouched,
    renamed,
    later,
    renamed,
    laterPage,
  ]);
});

it('hands over whole what the named pages hold, or the named files', async () => {
  const f = await build();
  const [first, second, other] = [
    await f.page(),
    await f.page(),
    await f.page(),
  ];
  const files = [
    await f.file(first),
    await f.file(first),
    await f.file(second),
  ];
  const elsewhere = await f.file(other);
  await f.rename(files[0]!, 'renamed.png');

  const held = await f.ask({ by: 'parent', ids: [first, second] });
  expect(idsOf(held)).toEqual([...files].sort());
  expect(held).toMatchObject({ left: [], after: null });
  const renamed = held.nodes.find((node) => node.id === files[0])!;
  expect(renamed.rootId).toBe(f.space);
  expect(
    new YDoc(decodeState(renamed.state)).getObject<{ name: string }>().name
  ).toBe('renamed.png');

  expect(
    idsOf(await f.ask({ by: 'id', ids: [elsewhere, first, 'unknown'] }))
  ).toEqual([elsewhere]);
});

it('goes on where the last answer ended', async () => {
  const f = await build();
  const page = await f.page();
  const files: string[] = [];
  for (let index = 0; index < 103; index++) files.push(await f.file(page));
  const first = await f.ask({ by: 'parent', ids: [page] });
  expect(first.nodes).toHaveLength(100);
  const rest = await f.ask({ by: 'parent', ids: [page], after: first.after! });
  expect(rest.after).toBeNull();
  expect([...idsOf(first), ...idsOf(rest)]).toEqual([...files].sort());
}, 30_000);

it('names a file whose history is too long, and still hands over the others', async () => {
  const f = await build();
  const page = await f.page();
  const [long, short] = [await f.file(page), await f.file(page)];
  await database
    .updateTable('node_updates')
    .set({ data: Buffer.alloc(3 * 1024 * 1024) })
    .where('node_id', '=', long)
    .execute();
  const answer = await f.ask({ by: 'parent', ids: [page] });
  expect(idsOf(answer)).toEqual([short]);
  expect(answer.left).toEqual([long]);
});

it('gives nothing away to someone who may not read the space', async () => {
  const f = await build();
  const page = await f.page();
  const file = await f.file(page);
  for (const question of [
    { by: 'parent', ids: [page] },
    { by: 'id', ids: [file] },
  ] as const)
    expect(
      await f.ask({ ...question, ids: [...question.ids] }, f.outsiderHeaders)
    ).toEqual({ nodes: [], left: [], after: null });
});

it('refuses an empty or oversized question', async () => {
  const f = await build();
  for (const ids of [[], Array.from({ length: 51 }, (_, index) => `n${index}`)])
    expect((await f.send({ by: 'id', ids })).statusCode).toBe(400);
});
