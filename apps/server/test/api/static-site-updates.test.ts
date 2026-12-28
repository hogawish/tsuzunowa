import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import {
  openSiteFolder,
  updateWithKey,
} from '@colanode/server/commands/static-site-folder';
import { database } from '@colanode/server/data/database';
import { saveAvatar } from '@colanode/server/lib/avatars';
import { updateNode } from '@colanode/server/lib/nodes';
import { calculateSpace } from '@colanode/server/lib/record-results';
import { storage } from '@colanode/server/lib/storage';

import { buildTestApp } from '../helpers/app';
import { setupSite, type SiteFixture } from '../helpers/static-site';
import { unpack } from '../helpers/zip';

// Each test exports many times.
vi.setConfig({ testTimeout: 30_000 });

const app = buildTestApp();
afterAll(() => app.close());

let site: SiteFixture;
let directory: string;
beforeEach(async () => {
  site = await setupSite(app);
  directory = await mkdtemp(path.join(tmpdir(), 'site-'));
});
afterEach(() => rm(directory, { recursive: true }));

/** Speaks to the app under test the way the program does over the network. */
const send = (async (address: string, init: RequestInit = {}) => {
  const response = await site.inject({
    method: (init.method ?? 'GET') as 'GET',
    url: new URL(address).pathname + new URL(address).search,
    headers: init.headers as Record<string, string>,
    ...(init.body ? { payload: init.body as string } : {}),
  });
  return new Response(
    response.statusCode === 204 ? null : new Uint8Array(response.rawPayload),
    { status: response.statusCode }
  );
}) as unknown as typeof fetch;

const update = (options: object = {}) =>
  updateWithKey({
    server: 'http://server.invalid',
    key: site.key.headers.authorization!.replace('Bearer ', ''),
    workspace: site.owner.workspaceId,
    page: site.page,
    folder: openSiteFolder(directory),
    fetch: send,
    ...options,
  });

const readFolder = async () => {
  const folder = openSiteFolder(directory);
  const files = new Map<string, Buffer>();
  for (const name of [...(await folder.list()).keys()].sort())
    files.set(name, await readFile(path.join(directory, ...name.split('/'))));
  return files;
};
const wholeExport = async () => {
  const response = await site.inject({
    method: 'POST',
    url: `${site.agentBase}/nodes/${site.page}/static-site`,
    headers: site.key.headers,
    payload: { wait: 30, download: true },
  });
  expect(response.statusCode).toBe(200);
  const id = String(response.headers['x-export-id']);
  await site.inject({
    method: 'DELETE',
    url: `${site.agentBase}/static-sites/${id}`,
    headers: site.key.headers,
  });
  return new Map(
    [...unpack(response.rawPayload)].sort(([a], [b]) => (a < b ? -1 : 1))
  );
};
/** The folder has the same files as a new export, byte for byte. */
const expectSame = async () => {
  const [folder, whole] = [await readFolder(), await wholeExport()];
  expect([...folder.keys()]).toEqual([...whole.keys()]);
  for (const [name, content] of whole)
    expect(folder.get(name)!.equals(content), name).toBe(true);
};
const folderText = async () =>
  [...(await readFolder())]
    .map(([name, text]) => `${name}\n${text}`)
    .join('\n');

const change = async (id: string, values: object) => {
  const { attributes } = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  await database
    .updateTable('nodes')
    .set({ attributes: JSON.stringify({ ...attributes, ...values }) })
    .where('id', '=', id)
    .execute();
};
const remove = (id: string) =>
  database.deleteFrom('nodes').where('id', '=', id).execute();

it('ends up the same as a whole export after every kind of change', async () => {
  expect(await update()).toMatchObject({ changed: 0, removed: 0 });
  await expectSame();
  expect(await update()).toMatchObject({ added: 0, changed: 0, removed: 0 });

  // A new title changes that page and the shared lists. Not the pages below.
  await change(site.page, { name: 'Renamed handbook' });
  const { added, changed, removed } = await update();
  expect({ added, changed, removed }).toEqual({
    added: 0,
    // index.html, contents.html, assets/sidebar.js, and the page listing what
    // is missing, which names it.
    changed: 4,
    removed: 0,
  });
  await expectSame();

  // Text
  const row = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', site.page)
    .executeTakeFirstOrThrow();
  await database
    .updateTable('documents')
    .set({
      content: JSON.stringify(row.content).replace('Ask ', 'Now edited '),
    })
    .where('id', '=', site.page)
    .execute();
  expect(await update()).toMatchObject({ added: 0, changed: 1, removed: 0 });
  expect(await folderText()).toContain('Now edited');
  await expectSame();

  // Rows and pages come, move and go
  const second = await site.addRow(site.table, 'Second row', 'open');
  const page = await site.add(IdType.Page, {
    type: 'page',
    parentId: site.page,
    name: 'Another page',
  });
  expect(await update()).toMatchObject({ added: 2, removed: 0 });
  await expectSame();
  await change(site.child, { parentId: page });
  expect(await update()).toMatchObject({ added: 0, removed: 0 });
  await expectSame();
  await remove(second);
  expect(await update()).toMatchObject({ removed: 1 });
  expect(await folderText()).not.toContain('Second row');
  await expectSame();
  await remove(site.child);
  await remove(page);
  expect(await update()).toMatchObject({ removed: 2 });
  expect(await folderText()).not.toContain('Another page');
  await expectSame();
});

it('takes out rows that a view hides by now, with their attachments', async () => {
  await update();
  expect(await folderText()).toContain('Shown row');
  await change(site.view, {
    filters: {
      f: {
        id: 'f',
        type: 'field',
        fieldId: 'state',
        operator: 'is_equal_to',
        value: 'nothing has this',
      },
    },
  });
  expect(await update()).toMatchObject({ removed: 1 });
  expect(await folderText()).not.toContain('Shown row');
  await expectSame();
});

it('takes along new results of rollups, though no row was changed', async () => {
  // The rows behind the results are not in the export themselves.
  const taskPage = await site.add(IdType.Page, {
    type: 'page',
    parentId: site.space,
    name: 'Tasks elsewhere',
  });
  const tasks = await site.add(IdType.Database, {
    type: 'database',
    parentId: taskPage,
    name: 'Hidden tasks',
    fields: {
      hours: { id: 'hours', type: 'number', name: 'Hours', index: 'a0' },
    },
  });
  const addRow = (databaseId: string, name: string, fields: object) =>
    site.add(IdType.Record, {
      type: 'record',
      parentId: databaseId,
      databaseId,
      name,
      fields,
    });
  const hours = (value: number) => ({ hours: { type: 'number', value } });
  // The export lists a SHA-256 of every file, and four digits alone can turn up
  // in one. A number with a decimal point cannot.
  const task = await addRow(tasks, 'Task', hours(4321.5));
  const projects = await site.add(IdType.Database, {
    type: 'database',
    parentId: site.page,
    name: 'Projects',
    fields: {
      tasks: {
        id: 'tasks',
        type: 'relation',
        name: 'Tasks',
        index: 'a0',
        databaseId: tasks,
      },
      sum: {
        id: 'sum',
        type: 'rollup',
        name: 'Hours in all',
        index: 'a1',
        relationFieldId: 'tasks',
        targetFieldId: 'hours',
        aggregation: 'sum',
      },
    },
  });
  await site.add(IdType.DatabaseView, {
    type: 'database_view',
    parentId: projects,
    name: 'Large ones',
    index: 'a0',
    layout: 'table',
    fields: { sum: { id: 'sum', display: true } },
    filters: {
      f: {
        id: 'f',
        type: 'field',
        fieldId: 'sum',
        operator: 'is_greater_than',
        value: 10,
      },
    },
  });
  const related = (...value: string[]) => ({
    tasks: { type: 'string_array', value },
  });
  await addRow(projects, 'Project with hours', related(task));
  const steady = await addRow(tasks, 'Steady task', hours(77));
  await addRow(projects, 'Steady project', related(steady));
  await calculateSpace(site.space);
  await update();
  expect(await folderText()).toContain('4321.5');

  const setHours = async (value: number) =>
    expect(
      await updateNode({
        ...site.owner,
        nodeId: task,
        updater: (attributes) => {
          if (attributes.type === 'record')
            attributes.fields.hours = { type: 'number', value };
          return attributes;
        },
      })
    ).toBe(true);
  /** The page with the table, and that of the one row with another result. */
  const twoPages = { added: 0, changed: 2, removed: 0 };

  // Until it is calculated anew, the old number must not stay either.
  await setHours(8765.5);
  expect(await update()).toMatchObject(twoPages);
  expect(await folderText()).toContain('Calculating');
  expect(await folderText()).not.toContain('4321.5');
  await expectSame();

  // Only the saved result changes here.
  await calculateSpace(site.space);
  expect(await update()).toMatchObject(twoPages);
  expect(await folderText()).toContain('8765.5');
  expect(await folderText()).not.toContain('Calculating');
  await expectSame();
  expect(await update()).toMatchObject({ changed: 0 });

  // The view shows the row no longer.
  await setHours(1);
  await calculateSpace(site.space);
  expect(await update()).toMatchObject({ added: 0, removed: 1 });
  expect(await folderText()).toContain('Steady project');
  expect(await folderText()).not.toContain('Project with hours');
  await expectSame();

  // The rows behind the results are closed to the key.
  for (const id of [taskPage, tasks, task, steady]) {
    if (id === taskPage) await change(id, { parentId: site.otherSpace });
    await database
      .updateTable('nodes')
      .set({ root_id: site.otherSpace })
      .where('id', '=', id)
      .execute();
  }
  await update();
  expect(await folderText()).not.toContain('77</');
  await expectSame();
});

it('follows folders in folders', async () => {
  const folder = (parentId: string, name: string) =>
    site.add(IdType.Folder, { type: 'folder', parentId, name });
  const outer = await folder(site.space, 'Outer folder');
  const inner = await folder(outer, 'Inner folder');
  const deep = await folder(inner, 'Deep folder');
  const beside = await folder(outer, 'Folder beside');
  await change(site.page, { parentId: deep });
  await change(site.kept, { parentId: inner });
  site = { ...site, page: outer };
  await update();
  const text = await folderText();
  for (const name of ['Deep folder', 'Handbook', 'Shown row', 'kept.txt'])
    expect(text).toContain(name);
  await expectSame();

  // With everything below it, which keeps its files.
  await change(deep, { parentId: beside });
  expect(await update()).toMatchObject({ added: 0, removed: 0 });
  await expectSame();
  await change(inner, { name: 'Renamed folder' });
  expect(await update()).toMatchObject({ added: 0, removed: 0 });
  expect(await folderText()).not.toContain('Inner folder');
  await expectSame();

  // Out of the exported folder, and into it again.
  await change(beside, { parentId: site.space });
  expect((await update()).removed).toBeGreaterThan(3);
  for (const name of ['Folder beside', 'Handbook', 'Shown row'])
    expect(await folderText()).not.toContain(name);
  await expectSame();
  await change(beside, { parentId: inner });
  expect((await update()).added).toBeGreaterThan(3);
  await expectSame();
});

it('takes out what the key may not read any more', async () => {
  await update();
  await change(site.child, { parentId: site.otherSpace });
  await database
    .updateTable('nodes')
    .set({ root_id: site.otherSpace })
    .where('id', '=', site.child)
    .execute();
  expect(await update()).toMatchObject({ removed: 1 });
  expect(await folderText()).not.toContain('Child page');
  await expectSame();
});

it('sends attachments only when their content is new', async () => {
  await update();
  const { path: stored } = await database
    .selectFrom('uploads')
    .select('path')
    .where('file_id', '=', site.kept)
    .executeTakeFirstOrThrow();

  // Another name for the same content. The server need not even read it.
  await change(site.kept, { name: 'other name.txt' });
  const readable = await storage.download(stored);
  readable.stream.destroy();
  await update();
  expect(await folderText()).toContain('other name.txt');
  expect(await folderText()).not.toContain('kept.txt');
  await expectSame();

  // Another version
  const version = generateId(IdType.Version);
  const content = 'content of the next version';
  await storage.upload(
    stored,
    Buffer.from(content),
    'text/plain',
    BigInt(content.length)
  );
  await change(site.kept, { version, size: content.length });
  await database
    .updateTable('uploads')
    .set({ version_id: version, size: BigInt(content.length) } as never)
    .where('file_id', '=', site.kept)
    .execute();
  expect(await update()).toMatchObject({ added: 1, removed: 1 });
  const text = await folderText();
  expect(text).toContain(content);
  expect(text).not.toContain('attachment content');
  await expectSame();
});

it('keeps the uploaded icons of containers up to date', async () => {
  const draw = (background: string) =>
    sharp({ create: { width: 8, height: 8, channels: 4, background } })
      .png()
      .toBuffer();
  const setIcon = async (icon: string | null) => {
    const { content } = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', site.page)
      .executeTakeFirstOrThrow();
    const blocks = { ...(content as { blocks: object }).blocks };
    const box = { id: 'box', type: 'blockquote', parentId: site.page };
    Object.assign(blocks, {
      box: { ...box, index: 'a5', attrs: { container: true, icon } },
    });
    await database
      .updateTable('documents')
      .set({ content: JSON.stringify({ ...(content as object), blocks }) })
      .where('id', '=', site.page)
      .execute();
  };
  const listed = async () => {
    const list = path.join(directory, 'export.json');
    const { files } = JSON.parse(await readFile(list, 'utf8'));
    return Object.keys(files).filter((name) => name.includes('-icon.'));
  };
  /** The names in the archive that brings the folder up to date. */
  const sent = async () => {
    const list = await readFile(path.join(directory, 'export.json'), 'utf8');
    const response = await site.inject({
      method: 'POST',
      url: `${site.agentBase}/nodes/${site.page}/static-site`,
      headers: site.key.headers,
      payload: { wait: 30, download: true, previous: JSON.parse(list) },
    });
    expect(response.statusCode).toBe(200);
    await site.inject({
      method: 'DELETE',
      url: `${site.agentBase}/static-sites/${response.headers['x-export-id']}`,
      headers: site.key.headers,
    });
    return [...unpack(response.rawPayload).keys()].filter((name) =>
      name.includes('-icon.')
    );
  };

  await update();
  await setIcon(await saveAvatar(await draw('#ff000080')));
  expect(await sent()).toEqual([
    expect.stringMatching(/^new\/files\/[0-9a-f]{20}-icon\.png$/),
  ]);
  // The page and its icon
  expect(await update()).toMatchObject({ added: 1, changed: 1, removed: 0 });
  const [first, ...others] = await listed();
  expect(others).toEqual([]);
  expect(first).toMatch(/-icon\.png$/);
  expect(await folderText()).toContain(`src="${first}"`);
  await expectSame();

  // It is not sent again while it stays the same.
  await change(site.page, { name: 'Renamed handbook' });
  expect(await sent()).toEqual([]);
  expect(await update()).toMatchObject({ added: 0, removed: 0 });
  await expectSame();

  // Another one takes its place, and here it is a JPEG.
  await setIcon(await saveAvatar(await draw('#0000ff')));
  expect(await update()).toMatchObject({ added: 1, changed: 1, removed: 1 });
  const [second] = await listed();
  expect(second).toMatch(/-icon\.jpeg$/);
  expect(second).not.toBe(first);
  expect([...(await readFolder()).keys()]).not.toContain(first);
  await expectSame();

  // One that was deleted in the folder comes back.
  await rm(path.join(directory, second!));
  expect(await update()).toMatchObject({ added: 1, changed: 0, removed: 0 });
  await expectSame();

  await setIcon(null);
  expect(await update()).toMatchObject({ added: 0, changed: 1, removed: 1 });
  expect(await listed()).toEqual([]);
  await expectSame();
});

it('brings back what was changed or deleted in the folder', async () => {
  await update();
  const names = [...(await readFolder()).keys()];
  const page = names.find((name) => name.startsWith('pages/'))!;
  const attachment = names.find((name) => name.startsWith('files/'))!;
  await writeFile(path.join(directory, page), 'something else');
  await rm(path.join(directory, attachment));
  await writeFile(path.join(directory, 'my notes.txt'), 'mine');
  // As if an older export had been unpacked over it.
  const stale = `pages/${'0'.repeat(20)}.html`;
  await writeFile(path.join(directory, stale), 'an old row');
  expect(await update()).toMatchObject({
    added: 1,
    changed: 1,
    removed: 1,
    others: 1,
  });
  await rm(path.join(directory, 'my notes.txt'));
  await expectSame();
});

it('writes all of it when the list cannot be used, and says why', async () => {
  await update();
  const list = path.join(directory, 'export.json');
  const good = JSON.parse(await readFile(list, 'utf8'));
  await writeFile(list, 'not a list');
  expect(await update()).toMatchObject({ reason: 'damaged' });
  await expectSame();
  good.files['index.html'].size++;
  await writeFile(list, JSON.stringify(good));
  expect(await update()).toMatchObject({ reason: 'damaged' });
  await expectSame();
  await writeFile(list, JSON.stringify({ ...good, format: 0 }));
  expect(await update()).toMatchObject({ reason: 'other-format' });
  await expectSame();

  // The API says so too, for those who apply it themselves.
  const ask = async (previous: unknown) => {
    const response = await site.inject({
      method: 'POST',
      url: `${site.agentBase}/nodes/${site.page}/static-site`,
      headers: site.key.headers,
      payload: { wait: 30, previous },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().update;
  };
  expect(await ask(good)).toMatchObject({ applied: false, reason: 'damaged' });
  expect(await ask('text')).toMatchObject({ applied: false });
  // The list of a very large export is not turned away for its size.
  expect(await ask('x'.repeat(12 * 1024 * 1024))).toMatchObject({
    applied: false,
  });
  const now = JSON.parse(await readFile(list, 'utf8'));
  expect(await ask(now)).toMatchObject({ applied: true, changed: 0 });
});

it('does not leave exports on the server when it is killed', async () => {
  // Nothing that comes after the first download happens, not even cleaning up.
  let isKilled = false;
  const dying = (async (address: string, init?: RequestInit) => {
    if (isKilled) return new Promise(() => {});
    isKilled = address.endsWith('/file');
    return isKilled ? new Promise(() => {}) : send(address, init);
  }) as unknown as typeof fetch;
  // More often than the server keeps exports for one person.
  for (let time = 0; time < 7; time++) {
    isKilled = false;
    void update({ fetch: dying });
    await vi.waitFor(() => expect(isKilled).toBe(true), 10_000);
  }
  await update();
  await expectSame();
});

it('leaves folders alone that are not an export of this page', async () => {
  await writeFile(path.join(directory, 'report.doc'), 'mine');
  await expect(update()).rejects.toThrow('no export that can be updated');
  expect([...(await readFolder()).keys()]).toEqual(['report.doc']);
  await rm(path.join(directory, 'report.doc'));

  await update();
  const before = await readFolder();
  await expect(update({ page: site.child })).rejects.toThrow('another page');
  expect(await readFolder()).toEqual(before);
  await expect(update({ page: site.otherSpace })).rejects.toThrow(
    'unavailable'
  );
  expect(await readFolder()).toEqual(before);
});
