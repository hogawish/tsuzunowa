import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

import { generateId, IdType } from '@colanode/core';
import {
  openSiteFolder,
  updateWithKey,
} from '@colanode/server/commands/static-site-folder';
import { database } from '@colanode/server/data/database';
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
