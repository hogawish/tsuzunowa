import fs from 'node:fs';
import path from 'node:path';

import { sql } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  FileStatus,
  generateId,
  getSpaceChildIndex,
  IdType,
} from '@colanode/core';

import {
  addFile,
  addPage,
  countRows,
  type Device,
  homeOf,
  makeRoot,
  mergeBody,
  openEditor,
  readBody,
  startDevice,
} from './device';
import { workspaceDatabaseMigrations } from '../../src/databases/workspace';
import { mapNode } from '../../src/lib/mappers';
import { libraryDatabaseMigrations } from '../../src/services/libraries/library-database';
import type { LocalSpaceNode } from '../../src/types';
import { LIBRARY_DOMAIN } from '../../src/types/servers';

const DAY = 24 * 60 * 60 * 1000;

let root: string;
let device: Device;
let requests: string[];

beforeEach(async () => {
  requests = [];
  const refuse = (target: unknown) => {
    requests.push(String((target as { url?: string })?.url ?? target));
    throw new Error('No connection is allowed.');
  };
  vi.stubGlobal('fetch', async (target: unknown) => refuse(target));
  vi.stubGlobal(
    'WebSocket',
    class {
      constructor(target: unknown) {
        refuse(target);
      }
    }
  );
  root = makeRoot();
  device = await startDevice(root);
});

afterEach(async () => {
  await device.stop().catch(() => {});
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
  // Whatever a test did, none of it may have asked for a connection.
  expect(requests).toEqual([]);
});

const restart = async () => {
  await device.stop();
  device = await startDevice(root);
};

it('keeps pages, databases and text without a server or an account', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  const page = await addPage(library, await homeOf(library), 'Plan');
  const database = generateId(IdType.Database);
  await library.nodes.createNode({
    id: database,
    parentId: page,
    attributes: { type: 'database', name: 'Tasks', parentId: page, fields: {} },
  });
  await library.nodes.createNode({
    id: generateId(IdType.Record),
    parentId: database,
    attributes: {
      type: 'record',
      name: 'First',
      parentId: database,
      databaseId: database,
      fields: {},
    },
  });
  const type = await openEditor(library, page);
  await type('one', 'Hello');
  expect(
    await library.nodes.updateNode(page, (page) => ({
      ...page,
      name: 'Plan B',
    }))
  ).toBe('success');

  for (const table of ['servers', 'accounts', 'workspaces'] as const)
    expect(
      await device.app.database.selectFrom(table).selectAll().execute()
    ).toEqual([]);

  await restart();
  expect((await device.libraries.list()).map(({ name }) => name)).toEqual([
    'Notes',
  ]);
  const reopened = await device.libraries.open(id);
  expect(device.app.getWorkspace(reopened.userId)).toBe(reopened);
  const names = await reopened.database
    .selectFrom('nodes')
    .select('attributes')
    .orderBy('id')
    .execute();
  expect(names.map((row) => JSON.parse(row.attributes).name).sort()).toEqual([
    'First',
    'Home',
    'Plan B',
    'Tasks',
  ]);
  expect(await readBody(reopened, page)).toMatchObject({
    blocks: { one: { content: [{ text: 'Hello' }] } },
  });
});

it('settles every change and leaves nothing waiting', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  const type = await openEditor(library, page);
  for (let i = 0; i < 20; i++) await type(`b${i}`, `Line ${i}`);
  await library.nodes.updateNode(page, (page) => ({ ...page, name: 'New' }));

  const before = Number(await library.getRevision());
  expect(await library.mutations.sync()).toBe(true);
  expect(Number(await library.getRevision())).toBeGreaterThan(before);
  for (const table of [
    'mutations',
    'node_updates',
    'document_updates',
  ] as const)
    expect(await countRows(library, table)).toBe(0);
  expect(await mergeBody(library, page)).toEqual(await readBody(library, page));

  // A settled page can still be changed, from its state alone.
  expect(
    await library.nodes.updateNode(page, (page) => ({ ...page, name: 'Newer' }))
  ).toBe('success');
});

it('loses no edit that is written while others are being settled', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  const type = await openEditor(library, page);
  let writing = true;
  const settling = (async () => {
    while (writing) {
      await library.mutations.sync();
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  for (let i = 0; i < 150; i++) {
    await Promise.all([
      type(`b${i}`, `Line ${i}`),
      library.nodes.updateNode(page, (page) => ({ ...page, name: `N${i}` })),
    ]);
  }
  writing = false;
  await settling;
  await library.mutations.sync();

  const body = await readBody(library, page);
  expect(Object.keys(body!.blocks)).toHaveLength(150);
  expect(await mergeBody(library, page)).toEqual(body);
  const node = await library.database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', page)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes).name).toBe('N149');
});

it('finishes after a crash what was waiting before it', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  await library.mutations.sync();
  const type = await openEditor(library, page);
  await type('one', 'Written just before');
  expect(await countRows(library, 'mutations')).toBeGreaterThan(0);
  await device.crash(library);

  device = await startDevice(root);
  const reopened = await device.libraries.open(library.workspaceId);
  expect(await countRows(reopened, 'mutations')).toBe(0);
  expect(await mergeBody(reopened, page)).toMatchObject({
    blocks: { one: { content: [{ text: 'Written just before' }] } },
  });
});

it('does not let one change it cannot settle hold up the others', async () => {
  const library = await device.libraries.create('Notes');
  const home = await homeOf(library);
  const broken = await addPage(library, home, 'Broken');
  await library.database
    .insertInto('node_updates')
    .values({
      id: 'zz',
      node_id: broken,
      data: new Uint8Array([255, 255, 255]),
      created_at: new Date().toISOString(),
    })
    .execute();
  const fine = await addPage(library, home, 'Fine');
  expect(await library.mutations.sync()).toBe(false);

  const states = await library.database
    .selectFrom('node_states')
    .select('id')
    .execute();
  expect(states.map(({ id }) => id)).toContain(fine);
  expect(await countRows(library, 'mutations')).toBe(1);
});

it('holds an attachment as the original and never clears it as a cache', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  const file = await addFile(device, library, page, 'contents');
  const node = await library.database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', file.id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(node.attributes).status).toBe(FileStatus.Ready);
  expect(await countRows(library, 'uploads')).toBe(0);

  await library.database
    .updateTable('local_files')
    .set({ opened_at: new Date(Date.now() - 400 * DAY).toISOString() })
    .execute();
  await library.files.cleanupFiles();
  expect(fs.readFileSync(file.path, 'utf8')).toBe('contents');

  const saved = path.join(root, 'saved.txt');
  await library.files.initManualDownload(file.id, saved);
  expect(fs.readFileSync(saved, 'utf8')).toBe('contents');
});

it('finds its attachments after the folder has moved', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  const file = await addFile(device, library, page, 'contents');
  await device.stop();

  const moved = `${root}-moved`;
  fs.renameSync(root, moved);
  root = moved;
  device = await startDevice(root);
  const reopened = await device.libraries.open(library.workspaceId);
  const found = await reopened.files.getLocalFile(file.id, true);
  expect(found?.url).toBe(`local://${reopened.paths.file(file.id, '.txt')}`);
});

it('copies a page with its text and attachment', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  const file = await addFile(device, library, page, 'contents');
  const type = await openEditor(library, page);
  await type('one', 'Hello');
  await type(file.id, '', 'file');
  await library.mutations.sync();

  const copy = generateId(IdType.Page);
  const report = await library.nodeDuplicates.duplicate(page, copy);
  expect(report).toMatchObject({ missingFiles: [], childrenUnknown: false });
  const texts = Object.values((await readBody(library, copy))!.blocks);
  expect(texts).toContainEqual(
    expect.objectContaining({ content: [{ type: 'text', text: 'Hello' }] })
  );
  const copied = await library.database
    .selectFrom('nodes')
    .select(['id', 'attributes'])
    .where('parent_id', '=', copy)
    .where('type', '=', 'file')
    .executeTakeFirstOrThrow();
  expect(JSON.parse(copied.attributes).status).toBe(FileStatus.Ready);
  expect(fs.readFileSync(library.paths.file(copied.id, '.txt'), 'utf8')).toBe(
    'contents'
  );
});

it('takes everything below a page to the trash and brings it back', async () => {
  const library = await device.libraries.create('Notes');
  const home = await homeOf(library);
  const parent = await addPage(library, home, 'Parent');
  const page = await addPage(library, parent, 'Page');
  const child = await addPage(library, page, 'Child');
  const file = await addFile(device, library, child, 'contents');
  const outer = await openEditor(library, parent);
  await outer('text', 'Around it');
  await outer(page, '', 'page');
  const inner = await openEditor(library, child);
  await inner('one', 'Settled');
  await library.mutations.sync();
  await inner('two', 'Still waiting');
  const nodes = await library.database
    .selectFrom('nodes')
    .select(['id', 'attributes', 'root_id', 'created_at'])
    .orderBy('id')
    .execute();
  const body = await readBody(library, child);

  await library.nodes.deleteNode(page);
  expect(await countRows(library, 'nodes')).toBe(2);
  expect(Object.keys((await readBody(library, parent))!.blocks)).toEqual([
    'text',
  ]);
  expect(await library.trash.list()).toMatchObject([
    { id: page, name: 'Page', count: 3 },
  ]);
  expect(fs.existsSync(file.path)).toBe(true);

  const id = library.workspaceId;
  await restart();
  const reopened = await device.libraries.open(id);
  expect(await reopened.trash.restore(page)).toBe('restored');
  expect(
    await reopened.database
      .selectFrom('nodes')
      .select(['id', 'attributes', 'root_id', 'created_at'])
      .orderBy('id')
      .execute()
  ).toEqual(nodes);
  expect(await readBody(reopened, child)).toEqual(body);
  expect(await mergeBody(reopened, child)).toEqual(body);
  expect((await readBody(reopened, parent))!.blocks[page]).toMatchObject({
    type: 'page',
  });
  expect(await reopened.files.getLocalFile(file.id, false)).toMatchObject({
    id: file.id,
  });
  expect(await reopened.trash.list()).toEqual([]);
  expect(await countRows(reopened, 'library_trash_documents')).toBe(0);
  expect(
    await reopened.nodes.updateNode(child, (page) => ({ ...page, name: 'C2' }))
  ).toBe('success');
});

it('removes for good only what the trash has let go of', async () => {
  const library = await device.libraries.create('Notes');
  const home = await homeOf(library);
  const old = await addPage(library, home, 'Old');
  const oldFile = await addFile(device, library, old, 'old');
  const kept = await addPage(library, home, 'Kept');
  const keptFile = await addFile(device, library, kept, 'kept');
  await library.nodes.deleteNode(old);
  await library.nodes.deleteNode(kept);
  await library.libraryDatabase
    .updateTable('library_trash')
    .set({ deleted_at: new Date(Date.now() - 31 * DAY).toISOString() })
    .where('id', '=', old)
    .execute();

  expect(await library.trash.removeExpired()).toBe(1);
  expect(fs.existsSync(oldFile.path)).toBe(false);
  expect(fs.existsSync(keptFile.path)).toBe(true);
  expect((await library.trash.list()).map(({ id }) => id)).toEqual([kept]);

  expect(await library.trash.empty()).toBe(1);
  expect(fs.existsSync(keptFile.path)).toBe(false);
  expect(await countRows(library, 'library_trash_nodes')).toBe(0);
});

it('asks for the parent first when that was deleted too', async () => {
  const library = await device.libraries.create('Notes');
  const parent = await addPage(library, await homeOf(library), 'Parent');
  const page = await addPage(library, parent, 'Page');
  await library.nodes.deleteNode(page);
  await library.nodes.deleteNode(parent);
  expect(await library.trash.restore(page)).toBe('parent_missing');
  expect(await library.trash.restore(parent)).toBe('restored');
  expect(await library.trash.restore(page)).toBe('restored');
  expect(await library.trash.restore(page)).toBe('not_found');
});

it('opens in one place at a time', async () => {
  const library = await device.libraries.create('Notes');
  const other = await startDevice(root);
  await expect(other.libraries.open(library.workspaceId)).rejects.toMatchObject(
    {
      code: 'in_use',
    }
  );
  await other.stop();
  await device.libraries.close(library.workspaceId);
  await device.libraries.open(library.workspaceId);
});

it('is out of reach of what clears an account', async () => {
  const library = await device.libraries.create('Notes');
  await expect(library.delete()).rejects.toThrow();
  expect(library.paths.directory.startsWith(device.app.path.app)).toBe(false);
  expect(fs.existsSync(library.paths.database)).toBe(true);
});

it('refuses a damaged database and goes back to a backup', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  const page = await addPage(library, await homeOf(library), 'Plan');
  await restart();
  // Opening it makes the backup of the day.
  await device.libraries.open(id);
  const [backup] = await device.libraries.listBackups(id);
  await device.libraries.close(id);

  const { database } = device.storage.paths(id);
  const damaged = Buffer.alloc(fs.statSync(database).size, 7);
  fs.writeFileSync(database, damaged);
  await expect(device.libraries.open(id)).rejects.toMatchObject({
    code: 'damaged',
  });
  expect(fs.readFileSync(database).equals(damaged)).toBe(true);

  const restored = await device.libraries.restoreBackup(id, backup!.name);
  expect(
    await restored.database
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', page)
      .executeTakeFirst()
  ).toEqual({ id: page });
  const aside = fs
    .readdirSync(path.dirname(database))
    .find((name) => /\.replaced-\d+$/.test(name));
  expect(
    fs.readFileSync(path.join(path.dirname(database), aside!)).equals(damaged)
  ).toBe(true);
});

it('does not replace a missing database with an empty one', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  await device.libraries.close(id);
  const { database } = device.storage.paths(id);
  fs.rmSync(database);
  await expect(device.libraries.open(id)).rejects.toMatchObject({
    code: 'damaged',
  });
  expect(fs.existsSync(database)).toBe(false);
});

it('undoes a conversion that fails and refuses a newer database', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  const page = await addPage(library, await homeOf(library), 'Plan');
  await device.libraries.close(id);

  const next = '00099-next';
  try {
    libraryDatabaseMigrations[next] = {
      up: async (db) => {
        await db.deleteFrom('nodes').execute();
        throw new Error('It went wrong halfway.');
      },
    };
    await expect(device.libraries.open(id)).rejects.toMatchObject({
      code: 'upgrade_failed',
    });

    libraryDatabaseMigrations[next] = {
      up: async (db) => {
        await db.schema.createTable('later').addColumn('id', 'text').execute();
      },
    };
    const upgraded = await device.libraries.open(id);
    expect(
      await upgraded.database.selectFrom('nodes').select('id').execute()
    ).toContainEqual({ id: page });
    await device.libraries.close(id);
  } finally {
    delete libraryDatabaseMigrations[next];
  }
  await expect(device.libraries.open(id)).rejects.toMatchObject({
    code: 'too_new',
  });
});

it('asks for an export only when there is something new', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  await library.mutations.sync();
  const later = Date.now() + 8 * DAY;
  expect(await device.libraries.needsExport(id)).toBe(false);
  expect(await device.libraries.needsExport(id, later)).toBe(true);

  const manifest = (await device.storage.readManifest(id))!;
  await device.storage.writeManifest({
    ...manifest,
    exportedAt: new Date().toISOString(),
    exportedRevision: await library.getRevision(),
  });
  expect(await device.libraries.needsExport(id, later)).toBe(false);
});

it('exports what is there, says what is missing, and restores elsewhere', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  const page = await addPage(library, await homeOf(library), 'Plan');
  const file = await addFile(device, library, page, 'contents');
  const lost = await addFile(device, library, page, 'lost');
  const deleted = await addFile(device, library, page, 'in the trash');
  await library.nodes.deleteNode(deleted.id);
  const type = await openEditor(library, page);
  await type('one', 'Just written');
  fs.rmSync(lost.path);

  const archive = path.join(root, 'archive');
  expect(await device.libraries.export(id, archive)).toEqual({
    missing: [lost.id],
  });
  const later = Date.now() + 8 * DAY;
  expect(await device.libraries.needsExport(id, later)).toBe(false);
  expect(fs.readdirSync(device.storage.paths(id).backups)).toEqual([]);
  await expect(device.libraries.restore(archive)).rejects.toMatchObject({
    code: 'already_exists',
  });

  const elsewhere = makeRoot();
  const other = await startDevice(elsewhere);
  try {
    const manifest = await other.libraries.restore(archive);
    const restored = await other.libraries.open(manifest.id);
    expect(await mergeBody(restored, page)).toEqual(
      await readBody(library, page)
    );
    const path = restored.paths.file(file.id, '.txt');
    expect(fs.readFileSync(path, 'utf8')).toBe('contents');
    expect(await restored.files.getLocalFile(file.id, false)).toMatchObject({
      url: `local://${path}`,
    });
    expect(await restored.trash.restore(deleted.id)).toBe('restored');
    // Taking it out of the trash is a change that the file does not hold.
    expect(await other.libraries.needsExport(id, later)).toBe(true);
  } finally {
    await other.stop();
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

it('goes back to an export while the library is open', async () => {
  const library = await device.libraries.create('Notes');
  const id = library.workspaceId;
  const page = await addPage(library, await homeOf(library), 'Plan');
  const archive = path.join(root, 'archive');
  await device.libraries.export(id, archive);
  await library.nodes.deleteNode(page);

  await device.libraries.restore(archive, true);
  const restored = await device.libraries.open(id);
  expect(await countRows(restored, 'nodes')).toBe(2);
  expect((await device.libraries.list()).map(({ id }) => id)).toEqual([id]);
});

it('is listed to the screens like any other workspace, while it is open', async () => {
  const { mediator } = device.app;
  const list = () =>
    Promise.all([
      mediator.executeQuery({ type: 'workspace.list' }),
      mediator.executeQuery({ type: 'account.list' }),
      mediator.executeQuery({ type: 'server.list' }),
    ]);
  const { workspaceId, userId, accountId } =
    await device.libraries.create('Notes');

  const [workspaces, accounts, servers] = await list();
  expect(workspaces).toMatchObject([
    { userId, accountId, name: 'Notes', role: 'owner', localAvailable: true },
  ]);
  expect(accounts).toMatchObject([
    { id: accountId, server: LIBRARY_DOMAIN, localAvailable: true },
  ]);
  expect(accounts[0]!.token).not.toBe('');
  expect(servers).toMatchObject([
    { domain: LIBRARY_DOMAIN, attributes: { chatEnabled: false } },
  ]);
  expect(
    await mediator.executeQuery({
      type: 'creation.capability',
      accountId,
      userId,
    })
  ).toBe(true);

  await device.libraries.close(workspaceId);
  expect(await list()).toEqual([[], [], []]);
});

it('moves a page with everything below it, and only where it may go', async () => {
  const library = await device.libraries.create('Notes');
  const { userId } = library;
  const home = await homeOf(library);
  const plan = await addPage(library, home, 'Plan');
  const detail = await addPage(library, plan, 'Detail');
  const archive = await addPage(library, home, 'Archive');
  const other = generateId(IdType.Space);
  await library.nodes.createNode({
    id: other,
    parentId: null,
    attributes: {
      type: 'space',
      name: 'Other',
      visibility: 'private',
      collaborators: { [userId]: 'admin' },
    },
  });
  const ask = (
    action: 'preview' | 'apply',
    nodeId: string,
    originalParentId: string,
    parentId: string,
    after?: string | null
  ) => {
    const candidate = { nodeId, originalParentId, parentId, after };
    return library.nodes.moveHere(
      action === 'preview'
        ? { type: 'node.move', userId, action, candidate }
        : {
            type: 'node.move',
            userId,
            action,
            candidate,
            shares: 'keep',
            approval: 'library',
          }
    );
  };
  const parentOf = async (id: string) =>
    (
      await library.database
        .selectFrom('nodes')
        .select('parent_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).parent_id;

  expect(
    await library.nodes.moveHere({
      type: 'node.move',
      userId,
      action: 'list',
      nodeId: plan,
      parentId: home,
    })
  ).toEqual({
    action: 'list',
    list: {
      items: [{ id: archive, kind: 'page', name: 'Archive' }],
      nextCursor: null,
    },
  });
  for (const [from, to, reason] of [
    [home, detail, 'cycle'],
    [home, plan, 'cycle'],
    [home, other, 'different-space'],
    [home, home, 'same-parent'],
    [detail, archive, 'parent-changed'],
  ] as const) {
    expect(await ask('preview', plan, from, to)).toEqual({
      action: 'preview',
      result: { status: 'blocked', reason },
    });
    await expect(ask('apply', plan, from, to)).rejects.toThrow('Review it');
    expect(await parentOf(plan)).toBe(home);
  }

  expect(await ask('preview', plan, home, archive)).toMatchObject({
    result: {
      status: 'ready',
      itemCount: 2,
      from: [expect.any(String)],
      to: [expect.any(String), 'Archive'],
      isSameSpace: true,
    },
  });
  expect(await parentOf(plan)).toBe(home);
  expect(await ask('apply', plan, home, archive)).toMatchObject({
    result: { status: 'applied', itemCount: 2 },
  });

  // Dropped between others, it goes exactly there.
  const first = await addPage(library, archive, 'First');
  const last = await addPage(library, archive, 'Last');
  const between = await addPage(library, home, 'Between');
  expect(await ask('preview', between, home, archive, other)).toMatchObject({
    result: { reason: 'position-changed' },
  });
  await ask('apply', between, home, archive, first);
  const space = mapNode(
    await library.database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', home)
      .executeTakeFirstOrThrow()
  );
  const { children } = space as LocalSpaceNode;
  expect(
    getSpaceChildIndex(children ?? {}, [plan, first, last], between, first)
  ).toBe(children?.[between]?.index);

  // It is still so after a restart, for the row and for what it is made from.
  await library.mutations.sync();
  await device.stop();
  device = await startDevice(root);
  const again = await device.libraries.open(library.workspaceId);
  const moved = await again.nodes.updateNode(plan, (attributes) => ({
    ...attributes,
    name: 'Moved plan',
  }));
  expect(moved).toBe('success');
  expect(
    await again.database
      .selectFrom('nodes')
      .select(['id', 'parent_id'])
      .where('id', 'in', [plan, detail])
      .orderBy('id')
      .execute()
  ).toEqual(
    [
      { id: plan, parent_id: archive },
      { id: detail, parent_id: plan },
    ].sort((a, b) => (a.id < b.id ? -1 : 1))
  );
});

it('does not let an ordinary change move a page', async () => {
  const library = await device.libraries.create('Notes');
  const home = await homeOf(library);
  const page = await addPage(library, home, 'Plan');
  const parentId = await addPage(library, home, 'Archive');
  expect(
    await library.nodes.updateNode(page, (attributes) => ({
      ...attributes,
      parentId,
    }))
  ).toBe('unauthorized');
});

it('goes by its new name at once and after a restart', async () => {
  const library = await device.libraries.create('Notes');
  const { workspaceId } = library;
  await device.libraries.rename(workspaceId, '  Diary ');
  const names = async () => [
    (await device.app.mediator.executeQuery({ type: 'workspace.list' }))[0]!
      .name,
    (await device.libraries.list())[0]!.name,
  ];
  expect(await names()).toEqual(['Diary', 'Diary']);
  await expect(device.libraries.rename(workspaceId, ' ')).rejects.toThrow();

  await device.stop();
  device = await startDevice(root);
  await device.libraries.open(workspaceId);
  expect(await names()).toEqual(['Diary', 'Diary']);
});

it('can come back after going back to an earlier copy', async () => {
  const library = await device.libraries.create('Notes');
  const { workspaceId } = library;
  await device.libraries.close(workspaceId);
  const opened = await device.libraries.open(workspaceId);
  const [first] = await device.libraries.listBackups(workspaceId);
  const page = await addPage(opened, await homeOf(opened), 'Later');

  const earlier = await device.libraries.restoreBackup(
    workspaceId,
    first!.name
  );
  expect(await countRows(earlier, 'nodes')).toBe(1);
  const [before] = await device.libraries.listBackups(workspaceId);
  expect(before!.name).not.toBe(first!.name);

  const back = await device.libraries.restoreBackup(workspaceId, before!.name);
  expect(
    await back.database
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', page)
      .executeTakeFirst()
  ).toEqual({ id: page });
});

it('hands out an attachment from the disk, and no address of a server', async () => {
  const library = await device.libraries.create('Notes');
  const { userId } = library;
  const page = await addPage(library, await homeOf(library), 'Plan');
  const file = await addFile(device, library, page, 'hello');
  const ask = (id: string) =>
    device.app.mediator.executeQuery({
      type: 'file.download.request.get',
      id,
      userId,
    });
  expect(await ask(file.id)).toEqual({
    url: `local://${file.path}`,
    headers: {},
  });
  fs.rmSync(file.path);
  expect(await ask(file.id)).toBeNull();
});

it('opens a library of version 0.0.2 with everything in it', async () => {
  const library = await device.libraries.create('Notes');
  const { workspaceId } = library;
  const home = await homeOf(library);
  const page = await addPage(library, home, 'Plan');
  await (
    await openEditor(library, page)
  )('one', 'Hello');
  const file = await addFile(device, library, page, 'hello');
  const deleted = await addPage(library, home, 'Deleted');
  await library.nodes.deleteNode(deleted);
  await library.mutations.sync();

  // As that version left it: it had the text tables, and not the later ones.
  const later = [
    '00027-create-record-results-tables',
    '00026-drop-text-indexes',
  ];
  for (const name of later) {
    await workspaceDatabaseMigrations[name]!.down!(library.database);
    await sql`delete from kysely_migration where name = ${name}`.execute(
      library.database
    );
  }
  await sql`insert into node_texts (id, name) values (${page}, 'Plan')`.execute(
    library.database
  );
  await device.stop();

  device = await startDevice(root);
  const opened = await device.libraries.open(workspaceId);
  expect(await readBody(opened, page)).toMatchObject({
    blocks: { one: { content: [{ text: 'Hello' }] } },
  });
  expect(fs.readFileSync(file.path, 'utf8')).toBe('hello');
  expect(await opened.trash.restore(deleted)).toBe('restored');
  expect(await countRows(opened, 'nodes')).toBe(4);
  const { rows } = await sql<{ name: string }>`
    select name from sqlite_master where name like '%_texts'
  `.execute(opened.database);
  expect(rows).toEqual([]);
});

it('is not cleared together with what a browser keeps', async () => {
  const library = await device.libraries.create('Notes');
  const page = await addPage(library, await homeOf(library), 'Plan');
  await (
    await openEditor(library, page)
  )('one', 'Hello');
  const file = await addFile(device, library, page, 'hello');
  await library.database
    .updateTable('local_files')
    .set({ opened_at: new Date(0).toISOString() })
    .execute();

  const { storage } = device.app;
  storage.startClear();
  await expect
    .poll(async () => (await storage.getUsage()).clearing)
    .toBe(false);
  await library.files.clearFiles(() => false);

  expect((await storage.getUsage()).workspaces).toEqual([]);
  expect(await readBody(library, page)).not.toBeNull();
  expect(fs.readFileSync(file.path, 'utf8')).toBe('hello');
});

it('finds pages by name and by the text inside them', async () => {
  const library = await device.libraries.create('Notes');
  const home = await homeOf(library);
  const search = async (query: string, cursor?: string) =>
    (await device.app.mediator.executeQuery({
      type: 'body.search',
      userId: library.userId,
      query,
      cursor,
    }))!;
  const ids = async (query: string) =>
    (await search(query)).results.map(({ id }) => id);

  const named = await addPage(library, home, '来週の予定');
  const page = await addPage(library, named, 'Minutes');
  const type = await openEditor(library, page);
  await type('one', '来週の会議は "10%" 早く始まる\\');
  await type('two', 'ÉCOLE and Paragraph');
  expect(await search('来週')).toEqual({
    results: [
      { id: named, kind: 'page', name: '来週の予定', snippet: '' },
      {
        id: page,
        kind: 'page',
        name: 'Minutes',
        snippet: '来週の会議は "10%" 早く始まる\\',
      },
    ],
    nextCursor: null,
  });
  // Found before the change is final, in any case, and character by character.
  for (const query of ['école', 'AND para', '"10%"', '始まる\\', 'minutes'])
    expect(await ids(query)).toEqual([page]);
  // What only the file says is not text of the page.
  for (const query of ['rich_text', 'parentId', '10_', '週'])
    expect(await ids(query)).toEqual(query === '週' ? [named] : []);

  // A word that is bold in part is still one word.
  const content = (await readBody(library, page))!;
  content.blocks.one!.content = [
    { type: 'text', text: 'Tsu' },
    { type: 'text', text: 'zunowa', marks: [{ type: 'bold' }] },
  ];
  // Nothing shows a block whose parent is gone.
  content.blocks.lost = {
    ...content.blocks.two!,
    id: 'lost',
    parentId: 'gone',
    content: [{ type: 'text', text: 'Unreachable' }],
  };
  await library.database
    .updateTable('documents')
    .set({ content: JSON.stringify(content) })
    .where('id', '=', page)
    .execute();
  expect(await ids('tsuzuno')).toEqual([page]);
  expect(await ids('unreachable')).toEqual([]);

  // Deleted pages are not found, and are again once they are back.
  await library.nodes.deleteNode(named);
  expect(await ids('tsuzuno')).toEqual([]);
  await library.trash.restore(named);
  expect(await ids('tsuzuno')).toEqual([page]);

  for (let count = 0; count < 25; count++)
    await addPage(library, home, `Batch ${count}`);
  const first = await search('batch');
  const rest = await search('batch', first.nextCursor!);
  expect(first.results).toHaveLength(20);
  expect(rest.nextCursor).toBeNull();
  expect(
    new Set([...first.results, ...rest.results].map(({ id }) => id)).size
  ).toBe(25);
});

it('copies the library to a folder once a day while it changes', async () => {
  const { libraries } = device;
  const library = await libraries.create('No: 1');
  const id = library.workspaceId;
  const home = await homeOf(library);
  const folder = path.join(root, 'copies');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'mine.zip'), 'something else');
  const files = () => fs.readdirSync(folder).filter((name) => name !== 'full');
  const start = Date.now();
  const later = start + 8 * DAY;

  // Off until someone wants it, and not on without a folder.
  await libraries.copyIfDue(id);
  expect(
    (await libraries.setCopies(id, { isOn: true, folder: null })).isOn
  ).toBe(false);
  expect(await libraries.needsExport(id, later)).toBe(true);
  const first = await libraries.setCopies(id, { isOn: true, folder });
  expect(first).toMatchObject({ isOn: true, failure: null, pending: null });
  expect(first.names[0]).toMatch(/^No_ 1 \d{4}-\d\d-\d\d \d{6}-\d{3}\.zip$/);
  expect(files()).toHaveLength(2);
  // There is a copy, so nobody is asked for one.
  expect(await libraries.needsExport(id, later)).toBe(false);

  // Nothing new, then something new on the same day.
  await libraries.copyIfDue(id, start + 2 * DAY);
  await addPage(library, home, 'Plan');
  await libraries.copyIfDue(id, start + DAY / 2);
  expect(files()).toHaveLength(2);
  for (let day = 2; day < 6; day++) {
    await addPage(library, home, `Day ${day}`);
    await libraries.copyIfDue(id, start + day * DAY);
  }
  const kept = await libraries.getCopies(id);
  expect(kept.names).toHaveLength(3);
  expect(files().sort()).toEqual(['mine.zip', ...kept.names].sort());

  // It fails, the copies stay, and it is said only when that has lasted.
  fs.writeFileSync(path.join(folder, 'full'), '');
  await addPage(library, home, 'Late');
  await libraries.copyIfDue(id, start + 7 * DAY);
  await libraries.copyIfDue(id, start + 8 * DAY);
  expect(files().sort()).toEqual(['mine.zip', ...kept.names].sort());
  expect(await libraries.getCopyProblem(id, start + 9 * DAY)).toBeNull();
  expect(await libraries.getCopyProblem(id, start + 10 * DAY)).toMatchObject({
    message: 'The drive is full.',
  });
  fs.rmSync(path.join(folder, 'full'));
  await libraries.copyIfDue(id, start + 10 * DAY);
  const again = await libraries.getCopies(id);
  expect(again.failure).toBeNull();
  expect(again.names.slice(0, 2)).toEqual(kept.names.slice(1));
  expect(fs.readdirSync(device.storage.paths(id).backups)).toEqual([]);

  // The app was closed in the middle of one.
  fs.writeFileSync(path.join(folder, 'cut.zip.partial'), '');
  await device.app.metadata.set('library', `copies.${id}`, {
    ...again,
    pending: 'cut.zip',
  });
  // Going back is a change too, whatever the numbers say.
  await libraries.restore(path.join(folder, again.names[2]!), true);
  await libraries.open(id);
  await libraries.copyIfDue(id, start + 12 * DAY);
  const last = await libraries.getCopies(id);
  expect(last.names.slice(0, 2)).toEqual(again.names.slice(1));
  expect(files().sort()).toEqual(['mine.zip', ...last.names].sort());

  // The same moment twice: the file that is in the way stays.
  const reset = { ...last, names: [], copiedAt: null, revision: null };
  await device.app.metadata.set('library', `copies.${id}`, reset);
  await libraries.copyIfDue(id, start + 12 * DAY);
  expect((await libraries.getCopies(id)).failure).not.toBeNull();
  expect(files()).toHaveLength(4);

  // Another folder starts anew, and the files in the old one stay.
  const other = path.join(root, 'other');
  const lost = await libraries.setCopies(id, { isOn: true, folder: other });
  expect(lost).toMatchObject({ isOn: true, names: [], copiedAt: null });
  expect(lost.failure).not.toBeNull();
  expect(files()).toHaveLength(4);
});
