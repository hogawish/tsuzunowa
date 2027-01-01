import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import * as Y from 'yjs';

import {
  BODY_FORM,
  generateId,
  IdType,
  MutationStatus,
  type RichTextContent,
  richTextContentSchema as schema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';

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
let member: { userId: string; workspaceId: string; accountId: string };
let token: string;
let rootId: string;
let page: string;

beforeAll(async () => {
  await app.ready();
  const account = await createAccount({ email: 'body-forms@example.com' });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  ({ token } = await createDevice({ accountId: account.id }));
  member = {
    userId: user.id,
    workspaceId: workspace.id,
    accountId: account.id,
  };
});
beforeEach(async () => {
  rootId = await createSpaceNode(member);
  page = await createPageNode({ ...member, parentId: rootId, rootId });
});
afterAll(() => app.close());

const body = (texts: Record<string, string>): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(
    Object.entries(texts).map(([id, text], index) => [
      id,
      {
        id,
        type: 'paragraph',
        parentId: page,
        index: `a${index}`,
        content: [{ type: 'text', text }],
      },
    ])
  ),
});

const map = (values: object) => new Y.Map(Object.entries(values));
const list = (text: string) => Y.Array.from([map({ type: 'text', text })]);

/** A change as the versions before made it, where a text is in a list. */
const olderChange = (
  base: Uint8Array | null,
  write: (blocks: Y.Map<Y.Map<unknown>>) => void
) => {
  const doc = new Y.Doc();
  if (base) Y.applyUpdate(doc, base);
  const known = Y.encodeStateVector(doc);
  doc.transact(() => {
    const root = doc.getMap('object');
    if (!root.has('blocks')) {
      root.set('type', 'rich_text');
      root.set('blocks', new Y.Map());
    }
    write(root.get('blocks') as Y.Map<Y.Map<unknown>>);
  });
  return Y.encodeStateAsUpdate(doc, known);
};
const olderBody = (texts: Record<string, string>) =>
  olderChange(null, (blocks) => {
    for (const block of Object.values(body(texts).blocks))
      blocks.set(
        block.id,
        map({ ...block, content: list(block.content![0]!.text!) })
      );
  });

const edit = (update: Uint8Array, form?: number, documentId = page) => ({
  id: generateId(IdType.Mutation),
  createdAt: new Date().toISOString(),
  type: 'document.update',
  data: {
    documentId,
    updateId: generateId(IdType.Update),
    createdAt: new Date().toISOString(),
    data: encodeState(update),
    form,
  },
});
const send = async (...mutations: object[]): Promise<number[]> => {
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${member.workspaceId}/mutations`,
    headers: buildAuthHeader(token),
    payload: { mutations },
  });
  return response
    .json()
    .results.map(({ status }: { status: number }) => status);
};
const texts = async () => {
  const { content } = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', page)
    .executeTakeFirstOrThrow();
  return Object.values(schema.parse(content).blocks).map(
    (block) => block.content?.map(({ text }) => text).join('') ?? ''
  );
};
const read = async (
  type:
    | 'document.updates'
    | 'document.updates.text'
    | 'document.scoped.updates'
    | 'document.scoped.updates.text',
  cursor = '0'
) => {
  const output = await new DocumentUpdateSynchronizer(
    type,
    { ...member, deviceId: generateId(IdType.Device) },
    { type, rootId, documentId: page },
    cursor
  ).fetchData();
  return (output?.items ?? []).filter(({ data }) => data.documentId === page);
};
const { OK, INTERNAL_SERVER_ERROR, BAD_REQUEST } = MutationStatus;

/** A body in the older form, in which a newer app then wrote in `a`. */
const writeInBoth = async () => {
  const older = olderBody({ a: 'hello', b: 'second' });
  expect(await send(edit(older))).toEqual([OK]);
  const device = new YDoc(older);
  const newer = device.update(schema, body({ a: 'hello new', b: 'second' }))!;
  expect(await send(edit(newer, BODY_FORM))).toEqual([OK]);
  return { older, state: device.getState() };
};

it('keeps an edit of an older app waiting where it would write over a text', async () => {
  const { older, state } = await writeInBoth();
  const over = olderChange(older, (blocks) =>
    blocks.get('a')!.set('content', list('hello old'))
  );
  const waiting = edit(over);
  const elsewhere = edit(
    olderChange(older, (blocks) =>
      blocks.get('b')!.set('content', list('second old'))
    )
  );
  // The others that were sent along do not wait for it.
  expect(await send(waiting, elsewhere)).toEqual([INTERNAL_SERVER_ERROR, OK]);
  expect(await send(waiting)).toEqual([INTERNAL_SERVER_ERROR]);
  expect(await texts()).toEqual(['hello new', 'second old']);

  // Written again by the newer app on the same device, it is taken in once.
  const device = new YDoc(older);
  const renewed = device.update(schema, body({ a: 'old hello', b: 'second' }))!;
  const again = {
    ...waiting,
    data: { ...waiting.data, data: encodeState(renewed), form: BODY_FORM },
  };
  expect(await send(again)).toEqual([OK]);
  expect(await send(again)).toEqual([OK]);
  expect(await texts()).toEqual(['old hello new', 'second old']);
  expect(state.length).toBeGreaterThan(0);
});

it('does not hold up an edit for having been made long ago', async () => {
  const { older } = await writeInBoth();
  const device = new YDoc(older);
  const late = device.update(schema, body({ a: 'late hello', b: 'second' }))!;
  expect(await send(edit(late, BODY_FORM))).toEqual([OK]);
  expect(await texts()).toEqual(['late hello new', 'second']);
});

it('refuses an edit made on a page that did not show its text', async () => {
  const older = olderBody({ a: '', b: 'second' });
  expect(await send(edit(older, BODY_FORM))).toEqual([OK]);
  const wiped = olderChange(older, (blocks) => {
    blocks.delete('a');
    blocks.delete('b');
  });
  expect(await send(edit(wiped))).toEqual([BAD_REQUEST]);
});

it('waits for a body that is still being saved, under either name', async () => {
  const { older } = await writeInBoth();
  const streams = ['document.updates', 'document.updates.text'] as const;
  const cursors = await Promise.all(
    streams.map(async (type) => (await read(type)).at(-1)!.cursor)
  );
  const other = await createPageNode({ ...member, parentId: rootId, rootId });
  const trx = await database.startTransaction().execute();
  try {
    await trx
      .insertInto('document_updates')
      .values({
        id: generateId(IdType.Update),
        document_id: other,
        root_id: rootId,
        workspace_id: member.workspaceId,
        data: older,
        created_at: new Date(),
        created_by: member.userId,
      })
      .execute();
    const quick = new YDoc(older).update(
      schema,
      body({ a: 'hello', b: 'second, later' })
    )!;
    expect(await send(edit(quick, BODY_FORM))).toEqual([OK]);
    const readOn = (index: number) =>
      new DocumentUpdateSynchronizer(
        'test',
        { ...member, deviceId: generateId(IdType.Device) },
        { type: streams[index]!, rootId },
        cursors[index]!
      );
    for (const index of [0, 1]) {
      const stream = readOn(index);
      expect(await stream.fetchData()).toBeNull();
      expect(stream.isHeld).toBe(true);
    }
    // One page is read on its own, and nobody else writes in it.
    expect(await read('document.scoped.updates.text')).toHaveLength(1);

    await trx.commit().execute();
    const received = async (index: number) =>
      (await readOn(index).fetchData())?.items.map(
        ({ data }) => data.documentId
      );
    expect(await received(1)).toEqual([other, page]);
    // This one stops at the first change it cannot read, which is before both.
    expect(await received(0)).toBeUndefined();
  } finally {
    if (!trx.isCommitted) await trx.rollback().execute();
  }
});

it.each(['document.updates', 'document.scoped.updates'] as const)(
  'hands %s what came before the first change it cannot read',
  async (type) => {
    const { older, state } = await writeInBoth();
    const before = await read(type);
    const known = new YDoc(before.map(({ data }) => data.data));
    expect(known.getObject()).toEqual(new YDoc(older).getObject());

    // It is not told that it has the rest, and gets it once it is newer.
    const cursor = before.at(-1)!.cursor;
    expect(await read(type, cursor)).toEqual([]);
    for (const { data } of await read(`${type}.text`, cursor))
      known.applyUpdate(data.data);
    expect(known.getObject()).toEqual(new YDoc(state).getObject());
    expect(
      new YDoc(
        (await read(`${type}.text`)).map(({ data }) => data.data)
      ).getObject()
    ).toEqual(known.getObject());
  }
);

it('stores two boxes that were moved into each other as everyone sees them', async () => {
  const box = (id: string, parentId = page) => ({
    id,
    type: 'blockquote',
    parentId,
    index: 'a1',
  });
  const inside = Object.values(body({ x: 'in c', y: 'in d' }).blocks).map(
    (block, at) => ({ ...block, parentId: 'cd'[at]! })
  );
  const boxes = (c = page, d = page) => ({
    type: 'rich_text' as const,
    blocks: Object.fromEntries(
      [box('c', c), box('d', d), ...inside].map((block) => [block.id, block])
    ),
  });
  const device = new YDoc();
  const made = device.update(schema, boxes())!;
  const other = new YDoc(made);
  expect(
    await send(
      edit(made, BODY_FORM),
      edit(device.update(schema, boxes('d'))!, BODY_FORM),
      edit(other.update(schema, boxes(page, 'c'))!, BODY_FORM)
    )
  ).toEqual([OK, OK, OK]);
  const { content } = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', page)
    .executeTakeFirstOrThrow();
  expect(content).toMatchObject(boxes(page, 'c'));
});
