import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import {
  type Block,
  generateId,
  IdType,
  type RichTextContent,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import { eventBus } from '@colanode/server/lib/event-bus';

import { seedAgent } from '../helpers/agent';
import { buildTestApp } from '../helpers/app';
import { createPageNode } from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

let agent: Awaited<ReturnType<typeof seedAgent>>;
let page: string;
beforeAll(async () => {
  agent = await seedAgent(app, '127.21');
});
const newPage = (parentId = agent.space) =>
  createPageNode({
    workspaceId: agent.workspaceId,
    userId: agent.userId,
    parentId,
    rootId: parentId,
  });
beforeEach(async () => {
  page = await newPage();
});

const stored = async (id = page) => {
  const row = await database
    .selectFrom('documents')
    .select(['content', 'revision'])
    .where('id', '=', id)
    .executeTakeFirst();
  return row && { ...row, content: row.content as RichTextContent };
};
const top = async (id = page) =>
  Object.values((await stored(id))?.content.blocks ?? {})
    .filter((block) => block.parentId === id)
    .sort((a, b) => (a.index < b.index ? -1 : 1));
const url = (id = page) => `${id}/body/blocks`;
const insert = (blocks: unknown, rest: object = {}, id = page) =>
  agent.write('POST', url(id), { expectedRevision: null, blocks, ...rest });
const paragraphs = (...texts: string[]) =>
  texts.map((text) => ({ type: 'paragraph', text }));
const words = async (id = page) =>
  (await top(id)).map(({ content }) => content?.[0]?.text ?? null);

it('adds many kinds of blocks at once and tells the apps', async () => {
  const publish = vi.spyOn(eventBus, 'publish');
  const response = await insert([
    { type: 'heading1', text: 'Plan' },
    {
      type: 'paragraph',
      background: 'yellow',
      text: [
        'See ',
        { text: 'this', bold: true, color: 'red', link: 'https://example.com' },
      ],
    },
    { type: 'bulletList', items: ['one', { text: 'two', children: [] }] },
    { type: 'orderedList', items: ['first'] },
    { type: 'taskList', items: [{ text: 'done', checked: true }] },
    { type: 'blockquote', text: 'quote' },
    { type: 'horizontalRule' },
    { type: 'codeBlock', code: 'a = 1', language: 'python' },
    {
      type: 'table',
      headerRow: true,
      rows: [
        ['A', 'B'],
        ['1', '2'],
      ],
    },
    { type: 'toggle', text: 'more', children: paragraphs('inside') },
    {
      type: 'columnList',
      columns: [paragraphs('left'), paragraphs('right')],
      widths: [1, 3],
    },
    { type: 'container', icon: '💡', background: 'blue', text: 'note' },
  ]);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  const blocks = await top();
  expect(response.json()).toEqual({
    revision: (await stored())!.revision,
    blockIds: blocks.map(({ id }) => id),
    removedBlocks: 0,
  });
  expect(blocks.map(({ type }) => type)).toEqual([
    'heading1',
    'paragraph',
    'bulletList',
    'orderedList',
    'taskList',
    'blockquote',
    'horizontalRule',
    'codeBlock',
    'table',
    'toggle',
    'columnList',
    'blockquote',
  ]);
  expect(blocks[1]).toMatchObject({
    attrs: { blockBackground: 'yellow' },
    content: [
      { type: 'text', text: 'See ' },
      {
        text: 'this',
        marks: [
          { type: 'link', attrs: { href: 'https://example.com' } },
          { type: 'bold' },
          { type: 'color', attrs: { color: 'red' } },
        ],
      },
    ],
  });
  expect(publish.mock.calls.map(([event]) => event.type)).toEqual(
    expect.arrayContaining(['document.updated', 'document.update.created'])
  );
  publish.mockRestore();

  const read = (await agent.read('GET', `${page}/body`)).json();
  expect(
    (Object.values(read.content.blocks) as Block[])
      .filter(({ type }) => type === 'column')
      .sort((a, b) => (a.index < b.index ? -1 : 1))
      .map(({ attrs }) => attrs)
  ).toEqual([{ width: 0.5 }, { width: 1.5 }]);
  expect(Object.keys(read.content.blocks).sort()).toEqual(
    Object.keys((await stored())!.content.blocks).sort()
  );
  expect(read.omittedBlocks).toBe(0);
});

it('inserts, replaces and deletes a range and keeps the other blocks', async () => {
  const first = (await insert(paragraphs('a', 'b', 'c', 'd'))).json();
  const [a, b, c, d] = first.blockIds as string[];
  const before = (await stored())!.content.blocks;

  const added = await insert(paragraphs('a2'), {
    expectedRevision: first.revision,
    after: a,
  });
  expect(await words()).toEqual(['a', 'a2', 'b', 'c', 'd']);
  const start = await insert(paragraphs('0'), {
    expectedRevision: added.json().revision,
    after: 'start',
  });
  const replaced = await agent.write('PATCH', url(), {
    expectedRevision: start.json().revision,
    firstBlockId: b,
    lastBlockId: c,
    blocks: [{ type: 'heading2', text: 'new' }],
  });
  expect(replaced.statusCode, replaced.body).toBe(200);
  expect(replaced.json().removedBlocks).toBe(2);
  expect(await words()).toEqual(['0', 'a', 'a2', 'new', 'd']);

  const deleted = await agent.write('PATCH', url(), {
    expectedRevision: replaced.json().revision,
    firstBlockId: a,
    blocks: [],
  });
  expect(deleted.json()).toMatchObject({ blockIds: [], removedBlocks: 1 });
  expect(await words()).toEqual(['0', 'a2', 'new', 'd']);
  expect((await stored())!.content.blocks[d!]).toEqual(before[d!]);

  const overwritten = await agent.write('PUT', url(), {
    expectedRevision: deleted.json().revision,
    blocks: paragraphs('only'),
  });
  expect(overwritten.statusCode).toBe(200);
  expect(await words()).toEqual(['only']);
  expect(Object.keys((await stored())!.content.blocks)).toHaveLength(1);
});

it('refuses other Spaces, keys that only read, and an old revision', async () => {
  const closed = await newPage(agent.hidden);
  expect((await insert(paragraphs('x'), {}, closed)).statusCode).toBe(403);
  expect(await stored(closed)).toBeUndefined();
  expect(
    (
      await agent.read('POST', url(), {
        expectedRevision: null,
        blocks: paragraphs('x'),
      })
    ).statusCode
  ).toBe(403);
  expect(await stored()).toBeUndefined();

  const { revision, blockIds } = (await insert(paragraphs('a'))).json();
  const saved = await stored();
  for (const [method, body] of [
    ['POST', { blocks: paragraphs('x') }],
    ['PATCH', { blocks: [], firstBlockId: blockIds[0] }],
    ['PUT', { blocks: paragraphs('x') }],
  ] as const) {
    const old = await agent.write(method, url(), {
      ...body,
      expectedRevision: '1',
    });
    expect(old.statusCode).toBe(409);
    const denied = await agent.read(method, url(), {
      ...body,
      expectedRevision: revision,
    });
    expect(denied.statusCode).toBe(403);
  }
  expect((await insert(paragraphs('x'))).statusCode).toBe(409);
  expect(await stored()).toEqual(saved);
});

const deep = (depth: number): object =>
  depth === 0
    ? { type: 'paragraph', text: 'x' }
    : { type: 'blockquote', children: [deep(depth - 1)] };

it.each([
  ['blocks[1].type', [...paragraphs('ok'), { type: 'video', text: 'x' }]],
  ['blocks[0].text', [{ type: 'paragraph' }]],
  ['blocks[0]', [{ type: 'paragraph', text: 'x', index: 'a0' }]],
  [
    'blocks[0].text[0].link',
    [{ type: 'paragraph', text: [{ text: 'x', link: 'javascript:alert(1)' }] }],
  ],
  [
    'blocks[0].text[0].color',
    [{ type: 'paragraph', text: [{ text: 'x', color: 'teal' }] }],
  ],
  [
    'blocks[0].children[0].items[0].text',
    [
      {
        type: 'toggle',
        text: 't',
        children: [{ type: 'taskList', items: [{ checked: true }] }],
      },
    ],
  ],
  ['blocks[0].rows[1]', [{ type: 'table', rows: [['a', 'b'], ['c']] }]],
  ['blocks[0].text', paragraphs('a\0b')],
  ['blocks', []],
  ['blocks', undefined],
  ['blocks[0].text', paragraphs('x'.repeat(200_001))],
  ['blocks[3000]', paragraphs(...Array<string>(3001).fill('x'))],
  [/^blocks\[0\]\.children/, [deep(12)]],
  ['request', [deep(80)]],
])('refuses all of a request at %s', async (path, blocks) => {
  const response = await insert(blocks);
  expect(response.statusCode).toBe(422);
  const { errors } = response.json();
  expect(errors).toEqual([
    {
      path: typeof path === 'string' ? path : expect.stringMatching(path),
      message: expect.any(String),
    },
  ]);
  expect(await stored()).toBeUndefined();
});

it('names an unknown setting, block or range', async () => {
  const { revision, blockIds } = (await insert(paragraphs('a', 'b'))).json();
  const send = async (
    method: 'POST' | 'PATCH',
    body: Record<string, unknown>
  ) => {
    const response = await agent.write(method, url(), {
      expectedRevision: revision,
      blocks: paragraphs('x'),
      ...body,
    });
    return [response.statusCode, response.json().errors?.[0].path];
  };
  const other = generateId(IdType.Block);
  expect(await send('POST', { after: other })).toEqual([422, 'after']);
  expect(await send('POST', { after: 'middle' })).toEqual([422, 'after']);
  expect(await send('POST', { position: 1 })).toEqual([422, 'request']);
  expect(await send('POST', { expectedRevision: 3 })).toEqual([
    422,
    'expectedRevision',
  ]);
  expect(await send('PATCH', {})).toEqual([422, 'firstBlockId']);
  expect(
    await send('PATCH', {
      firstBlockId: blockIds[1],
      lastBlockId: blockIds[0],
    })
  ).toEqual([422, 'lastBlockId']);
  expect(await words()).toEqual(['a', 'b']);
});

it('never removes a reference that the key cannot read', async () => {
  const link = generateId(IdType.Page);
  const text = generateId(IdType.Block);
  await createDocument({
    nodeId: page,
    workspaceId: agent.workspaceId,
    userId: agent.userId,
    content: {
      type: 'rich_text',
      blocks: {
        [text]: {
          id: text,
          type: 'paragraph',
          parentId: page,
          index: 'a0',
          content: [{ type: 'text', text: 'a' }],
        },
        [link]: { id: link, type: 'page', parentId: page, index: 'a1' },
      },
    },
  });
  const saved = await stored();
  const read = (await agent.write('GET', `${page}/body`)).json();
  expect(Object.keys(read.content.blocks)).toEqual([text]);
  expect(read.omittedBlocks).toBe(1);

  const overwrite = await agent.write('PUT', url(), {
    expectedRevision: read.revision,
    blocks: paragraphs('x'),
  });
  expect(overwrite.statusCode).toBe(422);
  expect(overwrite.json().errors[0]).toMatchObject({ path: 'blocks' });
  expect(overwrite.body).not.toContain(link);
  expect(
    (
      await agent.write('PATCH', url(), {
        expectedRevision: read.revision,
        firstBlockId: link,
        blocks: [],
      })
    ).statusCode
  ).toBe(422);
  expect(await stored()).toEqual(saved);

  const replaced = await agent.write('PATCH', url(), {
    expectedRevision: read.revision,
    firstBlockId: text,
    blocks: paragraphs('b'),
  });
  expect(replaced.statusCode).toBe(200);
  expect((await top()).map(({ type }) => type)).toEqual(['paragraph', 'page']);
  expect((await stored())!.content.blocks[link]).toEqual(
    saved!.content.blocks[link]
  );
});

it('edits inside a block without breaking its structure', async () => {
  const { revision } = (
    await insert([{ type: 'toggle', text: 't', children: paragraphs('a') }])
  ).json();
  const all = Object.values((await stored())!.content.blocks);
  const toggle = all.find(({ type }) => type === 'toggle')!;
  const [title, inner] = all
    .filter(({ parentId }) => parentId === toggle.id)
    .sort((a, b) => (a.index < b.index ? -1 : 1));
  const broken = await agent.write('PATCH', url(), {
    expectedRevision: revision,
    firstBlockId: title!.id,
    blocks: [{ type: 'heading1', text: 'x' }],
  });
  expect(broken.statusCode).toBe(422);
  const added = await insert([{ type: 'heading3', text: 'b' }], {
    expectedRevision: revision,
    after: inner!.id,
  });
  expect(added.statusCode).toBe(200);
  expect(
    (await stored())!.content.blocks[added.json().blockIds[0]]!.parentId
  ).toBe(toggle.id);
});

it('shows a database only if the key can read it', async () => {
  const make = async (parentId: string) =>
    (
      await agent.everywhere('POST', `${parentId}/databases`, {
        name: 'Rows',
        views: [
          { layout: 'table', name: 'All' },
          { layout: 'list', name: 'List' },
        ],
      })
    ).json();
  const own = await make(page);
  const elsewhere = await make(agent.space);
  const closed = await make(agent.hidden);

  for (const [path, block] of [
    ['blocks[0].databaseId', { databaseId: closed.id }],
    ['blocks[0].databaseId', { databaseId: page }],
    ['blocks[0].viewId', { databaseId: own.id, viewId: elsewhere.views[0].id }],
  ] as const) {
    const response = await insert([{ type: 'database', ...block }]);
    expect(response.statusCode).toBe(422);
    expect(response.json().errors[0].path).toBe(path);
  }
  expect(await stored()).toBeUndefined();

  const response = await insert([
    { type: 'database', databaseId: own.id },
    { type: 'database', databaseId: elsewhere.id },
    { type: 'database', databaseId: own.id, viewId: own.views[1].id },
  ]);
  expect(response.statusCode, response.body).toBe(200);
  const blocks = await top();
  expect(blocks[0]).toMatchObject({ id: own.id, attrs: { inline: true } });
  expect(blocks[1]!.attrs).toEqual({
    inline: true,
    sourceDatabaseId: elsewhere.id,
  });
  expect(blocks[2]!.attrs).toEqual({
    inline: true,
    sourceDatabaseId: own.id,
    sourceViewId: own.views[1].id,
  });
  const read = (await agent.read('GET', `${page}/body`)).json();
  expect(read.omittedBlocks).toBe(0);
  expect(read.content.blocks[own.id].attrs).toEqual({ databaseId: own.id });

  // Somebody shows a closed database on the same page.
  const wide = await agent.everywhere('POST', url(), {
    expectedRevision: response.json().revision,
    blocks: [{ type: 'database', databaseId: closed.id }],
  });
  expect(wide.statusCode).toBe(200);
  const partly = await agent.write('GET', `${page}/body`);
  expect(partly.json().omittedBlocks).toBe(1);
  expect(partly.body).not.toContain(closed.id);
  expect(
    (
      await agent.write('PUT', url(), {
        expectedRevision: wide.json().revision,
        blocks: paragraphs('x'),
      })
    ).statusCode
  ).toBe(422);
});

it('leaves the older routes as they were', async () => {
  const appended = await agent.write('POST', `${page}/body/append`, {
    expectedRevision: null,
    text: 'plain',
  });
  expect(appended.json()).toEqual({ revision: expect.any(String) });
  const [block] = await top();
  const edited = await agent.write(
    'PATCH',
    `${page}/body/paragraphs/${block!.id}`,
    { expectedRevision: appended.json().revision, text: 'edited' }
  );
  expect(edited.statusCode).toBe(200);
  expect(await words()).toEqual(['edited']);
});

it('takes an emoji or an uploaded image as the icon of a container', async () => {
  const image = '01jhzbza2kpyfc2qerwxx8vm06av';
  const box = (icon: string) => [{ type: 'container', icon, text: 'note' }];
  for (const icon of [
    'https://example.com/icon.png',
    'two words',
    '📌📌',
    image.slice(0, -2) + 'pg',
    image.toUpperCase(),
  ]) {
    const refused = await insert(box(icon));
    expect(refused.statusCode, icon).toBeGreaterThanOrEqual(400);
    expect(refused.statusCode, icon).toBeLessThan(500);
  }
  expect(await top()).toEqual([]);
  const response = await insert(box(image));
  expect(response.statusCode, response.body).toBe(200);
  expect((await top())[0]!.attrs).toMatchObject({
    container: true,
    icon: image,
  });
});
