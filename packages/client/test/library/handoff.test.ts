import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import { generateId, IdType } from '@colanode/core';

import {
  addFile,
  addPage,
  type Device,
  homeOf,
  makeRoot,
  openEditor,
  readBody,
  startDevice,
} from './device';
import { relinkBlocks } from '../../src/services/libraries/library-handoff';
import type { LibraryWorkspace } from '../../src/services/libraries/library-workspace';

let root: string;
let device: Device;
let library: LibraryWorkspace;
let home: string;
let page: string;
let inner: string;

beforeEach(async () => {
  root = makeRoot();
  device = await startDevice(root);
  library = await device.libraries.create('Notes');
  home = await homeOf(library);
  page = await addPage(library, home, 'Plan');
  inner = await addPage(library, page, 'Details');
  await (
    await openEditor(library, page)
  )('one', 'Hello');
});

afterEach(async () => {
  await device.stop().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

const id = () => library.workspaceId;
const begin = (nodeId = page) => device.libraries.beginHandoff(id(), nodeId);
const check = async () => {
  const { waiting, ended } = await device.libraries.checkHandoffs(id());
  return { waiting, ended };
};
const folder = (handoff: string) => path.join(root, 'moves', handoff);
const isHere = async (nodeId: string) =>
  !!(await library.database
    .selectFrom('nodes')
    .select('id')
    .where('id', '=', nodeId)
    .executeTakeFirst());

const offer = async (nodeIds = [page, inner]) => {
  const handoff = await begin();
  await device.libraries.offerHandoff(id(), handoff, {
    blob: new Blob(['the pages']),
    nodeIds,
  });
  return handoff;
};
const readMove = (handoff: string) =>
  JSON.parse(fs.readFileSync(path.join(folder(handoff), 'move.json'), 'utf8'));
/** What the other app writes once everything is on the server. */
const receive = (handoff: string, changes: object = {}) =>
  fs.writeFileSync(
    path.join(folder(handoff), 'result.json'),
    JSON.stringify({
      format: 'tsuzunowa-move-result',
      version: 1,
      id: handoff,
      result: 'received',
      at: new Date().toISOString(),
      sha256: readMove(handoff).file.sha256,
      origin: 'https://example.test',
      workspaceId: 'shared',
      nodes: { [page]: 'newpage', [inner]: 'newinner' },
      ...changes,
    })
  );
const restart = async () => {
  const libraryId = id();
  await device.stop();
  device = await startDevice(root);
  library = await device.libraries.open(libraryId);
};
let changes = 0;
const rename = (nodeId: string) =>
  library.nodes.updateNode(nodeId, (node) => ({
    ...node,
    name: `Changed ${++changes}`,
  }));

it('lets nothing change a page that is on its way, or what is inside', async () => {
  const other = await addPage(library, home, 'Other');
  const type = await openEditor(library, page);
  await begin();

  await expect(type('two', 'More')).rejects.toThrow();
  await expect(rename(page)).rejects.toThrow(/being moved/);
  await expect(rename(inner)).rejects.toThrow(/being moved/);
  await expect(addPage(library, inner, 'New')).rejects.toThrow(/being moved/);
  await expect(addFile(device, library, inner, 'text')).rejects.toThrow(
    /being moved/
  );
  await expect(library.nodes.deleteNode(inner)).rejects.toThrow(/being moved/);
  await expect(library.nodes.deleteNode(page)).rejects.toThrow(/being moved/);
  await expect(
    library.nodes.updateNode(
      other,
      (node) => ({ ...node, parentId: inner }) as typeof node,
      { moves: true }
    )
  ).rejects.toThrow(/being moved/);
  await expect(begin(inner)).rejects.toThrow('being moved already');
  await expect(begin(home)).rejects.toThrow('Only pages');

  // Everything around it goes on, and what was waiting is settled.
  expect(await rename(other)).toBe('success');
  expect(await library.mutations.sync()).toBe(true);
  expect(Object.keys((await readBody(library, page))!.blocks)).toEqual(['one']);
});

it('puts a page in the trash only once it has arrived, and links to it', async () => {
  const other = await addPage(library, home, 'Other');
  const type = await openEditor(library, other);
  await type('one', 'See the plan');
  await library.trash.changeBody(other, ({ blocks }) => {
    blocks.one!.content![0]!.marks = [
      {
        type: 'link',
        attrs: { href: `http://tauri.localhost/${id()}/${inner}#block=x` },
      },
    ];
    blocks[page] = { id: page, type: 'page', parentId: other, index: 'b' };
  });
  const { id: handoff } = await offer();
  expect(readMove(handoff)).toMatchObject({
    libraryId: id(),
    userId: library.userId,
    nodeId: page,
    name: 'Plan',
    file: { size: 9 },
  });
  expect((await check()).waiting).toMatchObject([{ id: handoff }]);
  expect(await isHere(page)).toBe(true);

  receive(handoff);
  expect(await check()).toEqual({
    waiting: [],
    ended: [
      {
        id: handoff,
        nodeId: page,
        name: 'Plan',
        outcome: 'received',
        url: 'https://example.test/shared/newpage',
      },
    ],
  });
  expect(await isHere(page)).toBe(false);
  expect(await isHere(inner)).toBe(false);
  expect(fs.existsSync(folder(handoff))).toBe(false);
  const links = Object.values((await readBody(library, other))!.blocks)
    .sort((a, b) => (a.index < b.index ? -1 : 1))
    .map(({ content }) => [
      content![0]!.text,
      content![0]!.marks![0]!.attrs!.href,
    ]);
  expect(links).toEqual([
    ['See the plan', 'https://example.test/shared/newinner'],
    ['Plan', 'https://example.test/shared/newpage'],
  ]);

  // It can still be taken back, and is a page like any other then.
  expect(await library.trash.restore(page)).toBe('restored');
  expect(await rename(page)).toBe('success');
  expect(await check()).toEqual({ waiting: [], ended: [] });
});

it('goes on after the app was closed at any point', async () => {
  // Begun, and never offered.
  await begin();
  await restart();
  expect(await check()).toEqual({ waiting: [], ended: [] });
  expect(await rename(page)).toBe('success');

  // Offered: it stays on its way.
  const { id: handoff } = await offer();
  await restart();
  expect((await check()).waiting).toHaveLength(1);
  await expect(rename(page)).rejects.toThrow(/being moved/);

  // Answered while it was closed, and cut off right after the trash.
  receive(handoff);
  await restart();
  await library.trash.add(page, handoff);
  await restart();
  expect(await check()).toEqual({ waiting: [], ended: [] });
  expect(fs.existsSync(folder(handoff))).toBe(false);
  expect(await isHere(page)).toBe(false);
});

it('gives the page back when it is cancelled, but not once it has arrived', async () => {
  const first = await offer();
  fs.writeFileSync(path.join(folder(first.id), 'progress.json'), '{}');
  // The other app has to be opened for that.
  expect(await device.libraries.cancelHandoff(first.id)).toBe(true);
  expect((await check()).ended).toMatchObject([{ outcome: 'cancelled' }]);
  expect(await rename(page)).toBe('success');
  // The other app still needs to know what to remove from the server.
  expect(fs.readdirSync(folder(first.id)).sort()).toEqual([
    'move.json',
    'progress.json',
    'result.json',
  ]);

  const second = await offer();
  expect(await device.libraries.cancelHandoff(second.id)).toBe(false);
  await check();
  expect(fs.existsSync(folder(second.id))).toBe(false);

  const third = await offer();
  receive(third.id);
  expect(await device.libraries.cancelHandoff(third.id)).toBe(false);
  expect((await check()).ended).toMatchObject([{ outcome: 'received' }]);
  expect(await isHere(page)).toBe(false);
});

it('gives the page back with the reason when the server cannot take it', async () => {
  // A later version may know more reasons.
  for (const [reason, known] of [
    ['outdated', 'outdated'],
    ['on-demand', 'on-demand'],
    ['new', undefined],
  ]) {
    const { id: handoff } = await offer();
    receive(handoff, { result: 'cancelled', reason });
    const [end] = (await check()).ended;
    expect(end).toMatchObject({ outcome: 'cancelled' });
    expect(end!.reason).toBe(known);
    expect(await rename(page)).toBe('success');
    expect(fs.existsSync(folder(handoff))).toBe(false);
  }
});

it('keeps the page when the answer is not about all of it', async () => {
  await expect(offer([page])).rejects.toThrow('could not be read');
  const [{ id: failed }] = (await check()).waiting as [{ id: string }];
  await device.libraries.abandonHandoff(id(), failed);

  for (const changes of [{ sha256: 'other' }, { nodes: { [page]: 'new' } }]) {
    const { id: handoff } = await offer();
    receive(handoff, changes);
    expect((await check()).ended).toMatchObject([{ outcome: 'kept' }]);
    expect(await rename(page)).toBe('success');
  }

  // One this version cannot read decides nothing.
  const { id: handoff } = await offer();
  receive(handoff, { version: 2 });
  expect((await check()).waiting).toHaveLength(1);
  expect(await isHere(page)).toBe(true);
});

it('gives the page back when the library was restored without its folder', async () => {
  const { id: handoff } = await offer();
  fs.rmSync(folder(handoff), { recursive: true });
  expect(await check()).toEqual({ waiting: [], ended: [] });
  expect(await rename(page)).toBe('success');
});

it('leaves the moves of another library alone', async () => {
  const { id: handoff } = await offer();
  const other = await device.libraries.create('Work');
  await device.libraries.checkHandoffs(other.workspaceId);
  expect(fs.readdirSync(folder(handoff)).sort()).toEqual([
    'move.json',
    'pages.zip',
  ]);
});

it('reads a page for an export with what it shows', async () => {
  const file = await addFile(device, library, page, 'hello');
  const lost = await addFile(device, library, page, 'lost');
  await addFile(device, library, page, 'not shown');
  fs.rmSync(lost.path);
  await library.trash.changeBody(page, ({ blocks }) => {
    for (const { id } of [file, lost])
      blocks[id] = { id, type: 'file', parentId: page, index: 'b' };
  });
  expect(await library.readExportHere(page)).toMatchObject({
    id: page,
    kind: 'page',
    name: 'Plan',
    content: { blocks: { one: { content: [{ text: 'Hello' }] } } },
    children: [{ id: inner, kind: 'page', name: 'Details' }],
    nextOffset: null,
    transfer: { files: [{ id: file.id, name: 'note.txt', size: 5 }] },
  });

  const database = generateId(IdType.Database);
  await library.nodes.createNode({
    id: database,
    parentId: page,
    attributes: { type: 'database', name: 'Tasks', parentId: page, fields: {} },
  });
  const view = generateId(IdType.DatabaseView);
  await library.nodes.createNode({
    id: view,
    parentId: database,
    attributes: {
      type: 'database_view',
      name: 'All',
      parentId: database,
      layout: 'table',
      index: 'a',
    },
  });
  expect(await library.readExportHere(database)).toMatchObject({
    kind: 'database',
    fields: {},
    transfer: { views: [{ id: view, name: 'All', layout: 'table' }] },
  });
  await expect(library.readExportHere('gone')).rejects.toThrow('no longer');
});

it('turns embedded databases into links and leaves other links alone', () => {
  const text = (href: string) => [
    { type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href } }] },
  ];
  const blocks = {
    a: {
      id: 'a',
      type: 'database',
      parentId: 'p',
      index: 'a',
      attrs: { sourceDatabaseId: 'moved' },
    },
    b: { id: 'b', type: 'paragraph', parentId: 'p', index: 'b' },
  } as Parameters<typeof relinkBlocks>[0];
  const kept = [
    'https://example.test/lib/moved',
    '/other/moved',
    '/lib/stays',
    'mailto:a@example.test',
  ];
  for (const [index, href] of kept.entries())
    blocks[`k${index}`] = {
      id: `k${index}`,
      type: 'paragraph',
      parentId: 'p',
      index: `c${index}`,
      content: text(href),
    };
  relinkBlocks(blocks, {
    moved: (id) => (id === 'moved' ? 'https://new.test/w/n' : null),
    nameOf: () => 'Tasks',
    workspaceId: 'lib',
  });
  expect(blocks.a).toBeUndefined();
  expect(
    Object.values(blocks).find(({ index }) => index === 'a')
  ).toMatchObject({
    type: 'paragraph',
    parentId: 'p',
    content: [
      {
        text: 'Tasks',
        marks: [{ attrs: { href: 'https://new.test/w/n' } }],
      },
    ],
  });
  expect(
    kept.map((_, index) => blocks[`k${index}`]!.content![0]!.marks![0]!.attrs)
  ).toEqual(kept.map((href) => ({ href })));
});
