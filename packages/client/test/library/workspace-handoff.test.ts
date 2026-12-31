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
  startDevice,
} from './device';
import type { LibraryWorkspace } from '../../src/services/libraries/library-workspace';

const DAY = 24 * 60 * 60 * 1000;

let root: string;
let device: Device;
let library: LibraryWorkspace;
let home: string;
let page: string;

beforeEach(async () => {
  root = makeRoot();
  device = await startDevice(root);
  library = await device.libraries.create('Notes');
  home = await homeOf(library);
  page = await addPage(library, home, 'Plan');
});

afterEach(async () => {
  await device.stop().catch(() => {});
  fs.rmSync(root, { recursive: true, force: true });
});

const id = () => library.workspaceId;
const place = (move: string, name = '') => path.join(root, 'moves', move, name);
const has = (move: string, name = '') => fs.existsSync(place(move, name));
const read = (move: string, name: string) =>
  JSON.parse(fs.readFileSync(place(move, name), 'utf8'));
const check = () => device.libraries.checkHandoffs(id());
const state = async () => (await check()).workspace?.state ?? null;
/** What the other app writes when a person presses Move there. */
const request = (move: string) => {
  fs.writeFileSync(place(move, 'progress.json'), '{}');
  fs.writeFileSync(place(move, 'start.json'), '{}');
};
const end = (move: string, more: object) =>
  fs.writeFileSync(
    place(move, 'result.json'),
    JSON.stringify({
      format: 'tsuzunowa-move-result',
      version: 1,
      id: move,
      at: new Date().toISOString(),
      ...more,
    })
  );
const receive = (move: string, nodes = [home, page]) =>
  end(move, {
    result: 'received',
    sha256: read(move, 'move.json').file.sha256,
    origin: 'https://example.test',
    workspaceId: 'shared',
    nodes: Object.fromEntries(nodes.map((node) => [node, `new${node}`])),
  });
const offer = (move: string, nodeIds = [home, page]) =>
  device.libraries.offerWorkspaceHandoff(id(), move, {
    blob: new Blob(['everything']),
    nodeIds,
  });
const handOver = async () => {
  const move = await device.libraries.askHandoff(id());
  request(move);
  await device.libraries.beginWorkspaceHandoff(id(), move);
  await offer(move);
  return move;
};
const restart = async (open = id()) => {
  await device.stop();
  device = await startDevice(root);
  library = await device.libraries.open(open);
};
const addSpace = () =>
  library.nodes.createNode({
    id: generateId(IdType.Space),
    parentId: null,
    attributes: {
      type: 'space',
      name: 'Another',
      visibility: 'private',
      collaborators: { [library.userId]: 'admin' },
    },
  });

it('is asked for by its size alone, and can be changed meanwhile', async () => {
  await addFile(device, library, page, 'text');
  const move = await device.libraries.askHandoff(id());
  expect(fs.readdirSync(place(move))).toEqual(['workspace.json']);
  expect(read(move, 'workspace.json')).toMatchObject({
    id: move,
    source: id(),
    name: 'Notes',
    nodes: 2,
    files: 1,
    fileBytes: 4,
  });
  expect(await state()).toBe('asking');

  // It goes by the same number, and is counted anew.
  await addPage(library, home, 'Later');
  await addSpace();
  expect(await device.libraries.askHandoff(id())).toBe(move);
  expect(read(move, 'workspace.json').nodes).toBe(4);
  await restart();
  expect(await device.libraries.askHandoff(id())).toBe(move);

  fs.writeFileSync(
    place(move, 'target.json'),
    JSON.stringify({ origin: 'https://example.test' })
  );
  request(move);
  expect((await check()).workspace).toEqual({
    id: move,
    state: 'requested',
    origin: 'https://example.test',
  });
});

it('changes nothing anywhere in it while it is on its way', async () => {
  const type = await openEditor(library, page);
  const move = await device.libraries.askHandoff(id());
  request(move);
  const [space] = await device.libraries.beginWorkspaceHandoff(id(), move);
  expect(space).toMatchObject({
    id: home,
    name: 'Home',
    pages: [{ id: page, name: 'Plan', kind: 'page' }],
  });
  expect(space).not.toHaveProperty('collaborators');
  expect(await state()).toBe('preparing');

  await expect(type('one', 'More')).rejects.toThrow();
  await expect(addPage(library, home, 'New')).rejects.toThrow(/being moved/);
  await expect(addSpace()).rejects.toThrow(/being moved/);
  await expect(library.nodes.deleteNode(home)).rejects.toThrow(/being moved/);
  await expect(device.libraries.beginHandoff(id(), page)).rejects.toThrow(
    'being moved already'
  );
  await expect(offer(move, [page])).rejects.toThrow('could not be read');
  await device.libraries.abandonWorkspaceHandoff(id(), move);
  await addSpace();
  expect(await state()).toBe('requested');
});

it('does not start while a page of it is on its way', async () => {
  const { id: other } = await device.libraries.beginHandoff(id(), page);
  const move = await device.libraries.askHandoff(id());
  request(move);
  const begin = () => device.libraries.beginWorkspaceHandoff(id(), move);
  await expect(begin()).rejects.toThrow('A page is still being moved');
  await addPage(library, home, 'Not held');
  await device.libraries.abandonHandoff(id(), other);
  await begin();
});

it('goes to the trash once all of it has arrived, and can come back', async () => {
  const move = await handOver();
  expect(read(move, 'move.json')).toMatchObject({
    kind: 'workspace',
    nodeId: id(),
  });
  expect(await state()).toBe('moving');
  await restart();
  expect(await state()).toBe('moving');
  receive(move);
  const library1 = id();
  expect(await check()).toMatchObject({
    workspace: null,
    workspaceEnd: { outcome: 'received' },
  });
  expect(device.libraries.getOpen(library1)).toBeNull();
  expect(await device.libraries.list()).toEqual([]);
  await expect(device.libraries.open(library1)).rejects.toThrow('in the trash');

  // The other app has not opened it yet, and still needs to know.
  const [moved] = await device.libraries.listMoved();
  expect(moved).toMatchObject({
    id: library1,
    name: 'Notes',
    url: 'https://example.test/shared',
  });
  expect(has(move, 'result.json')).toBe(true);
  expect(has(move, 'pages.zip')).toBe(false);
  fs.writeFileSync(place(move, 'opened.json'), '{}');
  await device.libraries.listMoved();
  expect(has(move)).toBe(false);

  await device.libraries.restoreMoved(library1);
  library = await device.libraries.open(library1);
  expect(await device.libraries.listMoved()).toEqual([]);
  await addPage(library, page, 'Goes on here');
  expect(await state()).toBeNull();
  expect(await device.libraries.askHandoff(id())).not.toBe(move);
});

it('does not go to the trash again after it was taken out', async () => {
  const move = await handOver();
  receive(move);
  await check();
  await device.libraries.restoreMoved(id());
  library = await device.libraries.open(id());
  expect((await check()).workspaceEnd).toBeNull();
  await addPage(library, home, 'Still here');
  expect(has(move, 'result.json')).toBe(true);
});

it('is removed for good after 30 days, or when a person says so', async () => {
  const other = (await device.libraries.create('Other')).workspaceId;
  receive(await handOver());
  await check();
  const folder = path.join(root, 'libraries', id());
  // Only one in the trash can be removed.
  await device.libraries.deleteMoved(other);
  expect((await device.libraries.list()).map(({ id }) => id)).toEqual([other]);

  expect(await device.libraries.listMoved(Date.now() + 29 * DAY)).toHaveLength(
    1
  );
  expect(fs.existsSync(folder)).toBe(true);
  expect(await device.libraries.listMoved(Date.now() + 31 * DAY)).toEqual([]);
  expect(fs.readdirSync(path.join(root, 'libraries'))).toEqual([other]);
});

it('stays when the answer is not about all of it', async () => {
  const move = await handOver();
  receive(move, [page]);
  expect((await check()).workspaceEnd).toMatchObject({ outcome: 'kept' });
  await addPage(library, page, 'Not lost');
  expect(await check()).toMatchObject({ workspace: null, workspaceEnd: null });
});

it('can be changed again when it is cancelled, and moved with a new number', async () => {
  const move = await handOver();
  expect(await device.libraries.cancelHandoff(move)).toBe(true);
  expect((await check()).workspaceEnd).toMatchObject({ outcome: 'cancelled' });
  await addPage(library, page, 'Goes on');
  // The other app removes what it wrote, and then the folder.
  expect(has(move, 'progress.json')).toBe(true);
  expect(has(move, 'pages.zip')).toBe(false);
  const next = await device.libraries.askHandoff(id());
  expect(next).not.toBe(move);
  expect(read(next, 'workspace.json').source).toBe(id());

  expect(await device.libraries.cancelHandoff(next)).toBe(false);
  expect(await state()).toBeNull();
  expect(has(next)).toBe(false);
});

it('writes the file anew when the app was closed on the way', async () => {
  const move = await device.libraries.askHandoff(id());
  request(move);
  await device.libraries.beginWorkspaceHandoff(id(), move);
  fs.writeFileSync(place(move, 'pages.zip'), 'half');
  await restart();
  expect(await state()).toBe('requested');
  await addPage(library, page, 'In between');
  expect(has(move, 'pages.zip')).toBe(false);
});

it('stops a move that an earlier copy of it knows nothing of', async () => {
  const { directory, database } = library.paths as {
    directory: string;
    database: string;
  };
  await device.stop();
  const kept = path.join(root, 'kept.db');
  fs.copyFileSync(database, kept);
  device = await startDevice(root);
  library = await device.libraries.open(path.basename(directory));
  const move = await handOver();
  await device.stop();
  for (const suffix of ['-wal', '-shm'])
    fs.rmSync(database + suffix, { force: true });
  fs.copyFileSync(kept, database);
  device = await startDevice(root);
  library = await device.libraries.open(path.basename(directory));
  expect(await state()).toBeNull();
  expect(read(move, 'result.json').result).toBe('cancelled');
});

it('leaves the folder of a page alone, and is left alone by it', async () => {
  const other = await addPage(library, home, 'Other');
  const move = await device.libraries.askHandoff(id());
  const handoff = await device.libraries.beginHandoff(id(), other);
  await device.libraries.offerHandoff(id(), handoff, {
    blob: new Blob(['a page']),
    nodeIds: [other],
  });
  const found = await check();
  expect(found.waiting).toEqual([handoff]);
  expect(found.workspace).toMatchObject({ id: move, state: 'asking' });
});
