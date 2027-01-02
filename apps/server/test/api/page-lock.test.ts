import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { z } from 'zod/v4';

import {
  FileStatus,
  generateId,
  IdType,
  pageAttributesSchema,
  type PageAttributes,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  createNode,
  fetchNodeUpdates,
  updateNode,
} from '@colanode/server/lib/nodes';

import { seedAgent } from '../helpers/agent';
import { buildTestApp } from '../helpers/app';
import { createPageNode } from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

const locked = {
  locked: true,
  message:
    'Nothing was written. This page is locked. Ask someone who can edit it to unlock it in the app before writing to it.',
};

let agent: Awaited<ReturnType<typeof seedAgent>>;
let page: string;
beforeAll(async () => {
  agent = await seedAgent(app, '127.31');
});
beforeEach(async () => {
  page = await createPageNode({
    workspaceId: agent.workspaceId,
    userId: agent.userId,
    parentId: agent.space,
    rootId: agent.space,
  });
});

const setLocked = (value: boolean) =>
  updateNode({
    nodeId: page,
    userId: agent.userId,
    workspaceId: agent.workspaceId,
    updater: (current) =>
      current.type === 'page' ? { ...current, locked: value } : null,
  });
const node = () =>
  database
    .selectFrom('nodes')
    .select(['attributes', 'revision'])
    .where('id', '=', page)
    .executeTakeFirstOrThrow();
const body = () =>
  database
    .selectFrom('documents')
    .select(['content', 'revision'])
    .where('id', '=', page)
    .executeTakeFirstOrThrow();

it('refuses what an agent writes to a locked page, and says why', async () => {
  const first = await agent.write('POST', `${page}/body/append`, {
    expectedRevision: null,
    text: 'Rules',
  });
  expect(first.statusCode, first.body).toBe(200);
  const file = generateId(IdType.File);
  await createNode({
    nodeId: file,
    rootId: agent.space,
    workspaceId: agent.workspaceId,
    userId: agent.userId,
    attributes: {
      type: 'file',
      parentId: page,
      name: 'plan.png',
      originalName: 'plan.png',
      mimeType: 'image/png',
      extension: '.png',
      subtype: 'image',
      size: 4,
      version: '1',
      status: FileStatus.Ready,
    },
  });
  await setLocked(true);

  const before = await body();
  const { revision } = await node();
  const [block] = Object.keys((before.content as RichTextContent).blocks);
  const expectedRevision = before.revision;
  for (const [method, path, payload] of [
    ['POST', 'body/append', { expectedRevision, text: 'x' }],
    [
      'POST',
      'body/blocks',
      { expectedRevision, blocks: [{ type: 'paragraph', text: 'x' }] },
    ],
    ['PATCH', `body/paragraphs/${block}`, { expectedRevision, text: 'x' }],
    ['POST', 'body/files', { expectedRevision, fileId: file }],
    ['PATCH', 'name', { expectedRevision: revision, name: 'x' }],
  ] as const) {
    const response = await agent.write(method, `${page}/${path}`, payload);
    expect(response.statusCode, path).toBe(409);
    expect(response.json(), path).toEqual(locked);
    // An agent that may only read is told nothing new.
    const reader = await agent.read(method, `${page}/${path}`, payload);
    expect(reader.statusCode, path).toBe(403);
  }
  expect(await body()).toEqual(before);
  expect((await node()).revision).toBe(revision);

  await setLocked(false);
  const again = await agent.write('POST', `${page}/body/append`, {
    expectedRevision,
    text: 'Now it works',
  });
  expect(again.statusCode, again.body).toBe(200);
});

it('tells an agent that a page is locked before it writes', async () => {
  const child = async () =>
    (await agent.read('GET', `${agent.space}/children`))
      .json()
      .items.find(({ id }: { id: string }) => id === page);
  expect((await agent.read('GET', page)).json()).not.toHaveProperty('locked');
  expect(await child()).not.toHaveProperty('locked');
  await setLocked(true);
  for (const path of [page, `${page}/body`])
    expect((await agent.read('GET', path)).json()).toMatchObject({
      locked: true,
    });
  expect(await child()).toMatchObject({ locked: true });
});

it('leaves what is inside a locked page alone', async () => {
  await setLocked(true);
  const created = await agent.write('POST', `${page}/children`, {
    type: 'page',
    name: 'Inside',
  });
  expect(created.statusCode, created.body).toBe(201);
  const child = created.json().id as string;
  const response = await agent.write('POST', `${child}/body/append`, {
    expectedRevision: null,
    text: 'Fine',
  });
  expect(response.statusCode, response.body).toBe(200);
});

it('stays locked when an app from before the lock renames the page', async () => {
  await setLocked(true);
  const doc = new YDoc((await fetchNodeUpdates(page)).map(({ data }) => data));
  const older = z.object(
    Object.fromEntries(
      Object.entries(pageAttributesSchema.shape).filter(
        ([key]) => key !== 'locked'
      )
    )
  );
  doc.update(older, {
    ...doc.getObject<PageAttributes>(),
    name: 'Renamed',
  } as never);
  expect(doc.getObject()).toMatchObject({ name: 'Renamed', locked: true });
});
