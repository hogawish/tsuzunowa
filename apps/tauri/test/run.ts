// Runs the services inside the app, on the real web view, Rust side and disk.
// `test/run.mjs` builds and starts it, and reads the report it prints.
import { AppService, LibraryService } from '@colanode/client/services';
import type { LibraryWorkspace } from '@colanode/client/services';
import {
  generateId,
  IdType,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { TauriFileSystem } from '@colanode/tauri/services/file-system';
import { invoke, type Invoke } from '@colanode/tauri/services/host';
import { TauriKyselyService } from '@colanode/tauri/services/kysely-service';
import { TauriLibraryStorage } from '@colanode/tauri/services/library-storage';
import { TauriPathService } from '@colanode/tauri/services/path-service';

let calls = 0;
const counted: Invoke = (...args) => {
  calls += 1;
  return invoke(...args);
};

const times: Record<string, string> = {};
const measure = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
  calls = 0;
  const start = performance.now();
  const result = await work();
  times[name] = `${(performance.now() - start).toFixed(1)} ms, ${calls} calls`;
  return result;
};

// In which order the parts of an object were written says nothing.
const inOrder = (_: string, value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort())
    : value;
const same = (name: string, actual: unknown, expected: unknown) => {
  const a = JSON.stringify(actual, inOrder);
  const b = JSON.stringify(expected, inOrder);
  if (a !== b) throw new Error(`${name}: ${a} is not ${b}`);
};

const refused = async (name: string, code: string, work: Promise<unknown>) => {
  const error = await work.then(
    () => null,
    (error: { code?: string }) => error
  );
  same(name, error?.code, code);
};

const run = async () => {
  const root = await counted<string>('data_folder');
  const fs = new TauriFileSystem(counted);
  const path = new TauriPathService(root);
  const app = new AppService(
    { type: 'desktop', platform: navigator.userAgent },
    fs,
    new TauriKyselyService(counted),
    path
  );
  await app.migrate();
  const storage = new TauriLibraryStorage(counted, fs, path);
  const libraries = new LibraryService(app, storage);

  const library = await measure('create a library', () =>
    libraries.create('日本語の書庫')
  );
  const id = library.workspaceId;
  const space = await library.database
    .selectFrom('nodes')
    .select('id')
    .executeTakeFirstOrThrow();

  const page = generateId(IdType.Page);
  await measure('create a page', () =>
    library.nodes.createNode({
      id: page,
      parentId: space.id,
      attributes: { type: 'page', name: '予定', parentId: space.id },
    })
  );
  const database = generateId(IdType.Database);
  await library.nodes.createNode({
    id: database,
    parentId: page,
    attributes: { type: 'database', name: 'DB', parentId: page, fields: {} },
  });
  await measure('create 500 records', async () => {
    for (let i = 0; i < 500; i++)
      await library.nodes.createNode({
        id: generateId(IdType.Record),
        parentId: database,
        attributes: {
          type: 'record',
          name: `Row ${i}`,
          parentId: database,
          databaseId: database,
          fields: {},
        },
      });
  });
  await measure('settle them', () => library.mutations.sync());
  const list = () =>
    app.mediator.executeQuery({
      type: 'node.list',
      userId: library.userId,
      filters: [{ field: ['type'], operator: 'eq', value: 'record' }],
      sorts: [],
    });
  same('records', (await measure('read 500 records', list)).length, 500);

  // An editor keeps its own copy and sends what changed.
  const ydoc = new YDoc();
  const content: RichTextContent = { type: 'rich_text', blocks: {} };
  const type = async (index: number) => {
    const block = `b${index}`;
    content.blocks[block] = {
      id: block,
      type: 'paragraph',
      parentId: page,
      index: `a${String(index).padStart(4, '0')}`,
      content: [{ type: 'text', text: `${index}行目` }],
    };
    const update = ydoc.update(richTextContentSchema, content);
    if (update) await library.documents.updateDocument(page, update);
  };
  await type(0);
  await measure('100 edits of a page', async () => {
    for (let i = 1; i <= 100; i++) await type(i);
  });

  const bytes = new Uint8Array(5_000_000).map((_, at) => (at * 31) % 251);
  const temp = path.tempFile('絵.png');
  await fs.writeFile(temp, bytes);
  const now = new Date().toISOString();
  await app.database
    .insertInto('temp_files')
    .values({
      id: 'temp',
      name: '絵.png',
      path: temp,
      size: bytes.length,
      subtype: 'image',
      mime_type: 'image/png',
      extension: '.png',
      created_at: now,
      opened_at: now,
    })
    .execute();
  const file = generateId(IdType.File);
  await measure('attach 5 MB', () =>
    library.files.createFile(file, 'temp', page)
  );
  const shown = async (library: LibraryWorkspace) => {
    const { url } = (await library.files.getLocalFile(file, false))!;
    return new Uint8Array(await (await fetch(url!)).arrayBuffer());
  };
  const equal = (a: Uint8Array) =>
    a.length === bytes.length && a.every((byte, at) => byte === bytes[at]);
  same('attachment', equal(await shown(library)), true);

  // The folder of the app is all that the page can reach.
  await refused('outside', 'refused', fs.readFile('C:\\Windows\\win.ini'));
  await refused(
    'export to an unchosen place',
    'refused',
    libraries.export(id, `${root}-out.zip`)
  );

  const target = `${root}-out.zip`;
  await counted('test_choose', { path: target });
  same('export', await measure('export', () => libraries.export(id, target)), {
    missing: [],
  });
  const nodes = (library: LibraryWorkspace) =>
    library.database
      .selectFrom('nodes')
      .select(['id', 'attributes'])
      .orderBy('id')
      .execute();
  const before = await nodes(library);

  // Going to the trash, and back to the export.
  await measure('delete the page', () => library.nodes.deleteNode(page));
  same('left', (await nodes(library)).length, 1);
  await refused('already here', 'already_exists', libraries.restore(target));
  await measure('restore', () => libraries.restore(target, true));
  same('listed', (await libraries.list()).length, 1);
  const restored = await measure('open', () => libraries.open(id));
  same('nodes', await nodes(restored), before);
  same('restored attachment', equal(await shown(restored)), true);
  const body = await restored.database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', page)
    .executeTakeFirstOrThrow();
  same('body', JSON.parse(body.content), content);

  await libraries.closeAll();
  await app.database.destroy();
};

run().then(
  () => invoke('test_done', { report: JSON.stringify({ ok: true, times }) }),
  (error) =>
    invoke('test_done', {
      report: JSON.stringify({ ok: false, error: String(error?.stack), times }),
    })
);
