import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { Kysely, SqliteDialect } from 'kysely';

import {
  BODY_FORM,
  generateId,
  IdType,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  AppService,
  type FileSystem,
  type KyselyService,
  LibraryError,
  libraryManifestSchema,
  LibraryService,
  type LibraryStorage,
  type LibraryWorkspace,
  type PathService,
} from '../../src/services';

export const makeRoot = () =>
  fs.mkdtempSync(path.join(os.tmpdir(), 'tsuzunowa-library-'));

const kysely: KyselyService = {
  build<T>({ path: file, readonly }: { path: string; readonly?: boolean }) {
    if (file !== ':memory:')
      fs.mkdirSync(path.dirname(file), { recursive: true });
    const sqlite = new DatabaseSync(file, {
      readOnly: readonly && file !== ':memory:',
    });
    try {
      if (!readonly) sqlite.exec('pragma journal_mode = wal');
    } catch (error) {
      sqlite.close();
      throw error;
    }
    return new Kysely<T>({
      dialect: new SqliteDialect({
        database: {
          prepare(sql) {
            const statement = sqlite.prepare(sql);
            return {
              reader: statement.columns().length > 0,
              run: (values) => statement.run(...(values as SQLInputValue[])),
              all: (values) => statement.all(...(values as SQLInputValue[])),
              iterate: (values) =>
                statement.iterate(...(values as SQLInputValue[])),
            };
          },
          close: () => sqlite.close(),
        },
      }),
    });
  },
  async delete(file) {
    fs.rmSync(file, { force: true });
  },
};

const files: FileSystem = {
  makeDirectory: async (dir) => void fs.mkdirSync(dir, { recursive: true }),
  exists: async (file) => fs.existsSync(file),
  size: async (file) => fs.statSync(file).size,
  delete: async (file) => fs.rmSync(file, { recursive: true, force: true }),
  copy: async (from, to) => fs.copyFileSync(from, to),
  readStream: async (file) => fs.readFileSync(file),
  writeStream: async (file) => {
    fs.writeFileSync(file, '');
    return new WritableStream({
      write: (chunk) => fs.appendFileSync(file, chunk),
    });
  },
  listFiles: async (dir) => fs.readdirSync(dir),
  readFile: async (file) => fs.readFileSync(file),
  writeFile: async (file, data) => fs.writeFileSync(file, data),
  url: async (file) => (fs.existsSync(file) ? `local://${file}` : null),
};

const appPaths = (root: string): PathService => {
  const app = path.join(root, 'app');
  const workspace = (id: string) => path.join(app, 'workspaces', id);
  return {
    app,
    appDatabase: path.join(app, 'app.db'),
    avatars: path.join(app, 'avatars'),
    temp: path.join(app, 'temp'),
    tempFile: (name) => path.join(app, 'temp', name),
    avatar: (id) => path.join(app, 'avatars', `${id}.jpeg`),
    workspace,
    workspaceDatabase: (id) => path.join(workspace(id), 'workspace.db'),
    workspaceFiles: (id) => path.join(workspace(id), 'files'),
    workspaceFile: (id, file, extension) =>
      path.join(workspace(id), 'files', file + extension),
    dirname: path.dirname,
    filename: (file) => path.parse(file).name,
    extension: path.extname,
    assets: app,
    fonts: app,
    emojisDatabase: ':memory:',
    iconsDatabase: ':memory:',
    font: (name) => name,
  };
};

const makeStorage = (root: string): LibraryStorage => {
  const home = path.join(root, 'libraries');
  const manifestOf = (id: string) => path.join(home, id, 'library.json');
  const read = (id: string) => {
    try {
      const manifest = libraryManifestSchema.parse(
        JSON.parse(fs.readFileSync(manifestOf(id), 'utf8'))
      );
      return manifest.id === id ? manifest : null;
    } catch {
      return null;
    }
  };
  return {
    handoffs: path.join(root, 'moves'),
    replaceFile: async (file, data) => {
      fs.writeFileSync(`${file}.new`, data);
      fs.renameSync(`${file}.new`, file);
    },
    writeOnce: async (file, data) => {
      if (!fs.existsSync(file)) fs.writeFileSync(file, data);
    },
    hash: async (file) =>
      createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    paths: (id) => ({
      directory: path.join(home, id),
      database: path.join(home, id, 'library.db'),
      files: path.join(home, id, 'files'),
      backups: path.join(home, id, 'backups'),
    }),
    join: path.join,
    listManifests: async () =>
      fs.existsSync(home)
        ? fs.readdirSync(home).flatMap((id) => read(id) ?? [])
        : [],
    readManifest: async (id) => read(id),
    writeManifest: async (manifest) => {
      const target = manifestOf(manifest.id);
      fs.writeFileSync(`${target}.new`, JSON.stringify(manifest));
      fs.renameSync(`${target}.new`, target);
    },
    rename: async (from, to) => fs.renameSync(from, to),
    // A folder stands in for the file, whose format is tested where it is made.
    writeArchive: async ({ database, files, manifest, target }) => {
      fs.mkdirSync(target);
      fs.copyFileSync(database, path.join(target, 'library.db'));
      if (fs.existsSync(files))
        fs.cpSync(files, path.join(target, 'files'), { recursive: true });
      fs.writeFileSync(
        path.join(target, 'library.json'),
        JSON.stringify(manifest)
      );
      return fs.existsSync(files) ? fs.readdirSync(files) : [];
    },
    writeCopy: async ({ folder, name, database, manifest }) => {
      const target = path.join(folder, name);
      if (fs.existsSync(target))
        throw new LibraryError('already_exists', 'It is already there.');
      fs.writeFileSync(`${target}.partial`, '');
      if (fs.existsSync(path.join(folder, 'full')))
        throw new Error('The drive is full.');
      fs.rmSync(`${target}.partial`);
      fs.mkdirSync(target);
      fs.copyFileSync(database, path.join(target, 'library.db'));
      fs.writeFileSync(
        path.join(target, 'library.json'),
        JSON.stringify(manifest)
      );
    },
    deleteCopy: async ({ folder, name }) => {
      for (const each of [name, `${name}.partial`])
        fs.rmSync(path.join(folder, each), { recursive: true, force: true });
    },
    readArchive: async (source, replace) => {
      const manifest = libraryManifestSchema.parse(
        JSON.parse(fs.readFileSync(path.join(source, 'library.json'), 'utf8'))
      );
      const target = path.join(home, manifest.id);
      if (fs.existsSync(target)) {
        if (!replace)
          throw new LibraryError('already_exists', 'It is already here.');
        fs.renameSync(target, `${target}.replaced-1`);
      }
      fs.cpSync(source, target, { recursive: true });
      return manifest;
    },
  };
};

/** One run of the app on one device. A second one on a root is a restart. */
export const startDevice = async (root: string) => {
  const app = new AppService(
    { type: 'desktop', platform: 'test' },
    files,
    kysely,
    appPaths(root)
  );
  await app.migrate();
  const storage = makeStorage(root);
  const libraries = new LibraryService(app, storage);
  return {
    app,
    storage,
    libraries,
    stop: async () => {
      await libraries.closeAll();
      await app.database.destroy();
    },
    /** Ends the way a power cut does: nothing is settled or said goodbye to. */
    crash: async (library: LibraryWorkspace) => {
      await library.database.destroy();
      await app.database.destroy();
    },
  };
};

export type Device = Awaited<ReturnType<typeof startDevice>>;

export const homeOf = async (library: LibraryWorkspace) =>
  (
    await library.database
      .selectFrom('nodes')
      .select('id')
      .where('type', '=', 'space')
      .executeTakeFirstOrThrow()
  ).id;

export const addPage = async (
  library: LibraryWorkspace,
  parentId: string,
  name: string
) => {
  const id = generateId(IdType.Page);
  await library.nodes.createNode({
    id,
    parentId,
    attributes: { type: 'page', name, parentId },
  });
  return id;
};

export const readBody = async (library: LibraryWorkspace, id: string) => {
  const row = await library.database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirst();
  return row ? (JSON.parse(row.content) as RichTextContent) : null;
};

/** The body as another reader puts it together: the state and the updates. */
export const mergeBody = async (library: LibraryWorkspace, id: string) => {
  const states = await library.database
    .selectFrom('document_states')
    .select('state as data')
    .where('id', '=', id)
    .execute();
  const updates = await library.database
    .selectFrom('document_updates')
    .select('data')
    .where('document_id', '=', id)
    .execute();
  return new YDoc(
    [...states, ...updates].map(({ data }) => data)
  ).getObject<RichTextContent>();
};

/** An editor on a page: it keeps its own copy and sends what changed. */
export const openEditor = async (library: LibraryWorkspace, pageId: string) => {
  const ydoc = new YDoc();
  const content = (await readBody(library, pageId)) ?? {
    type: 'rich_text' as const,
    blocks: {},
  };
  if (Object.keys(content.blocks).length > 0) {
    for (const { data } of [
      ...(await library.database
        .selectFrom('document_states')
        .select('state as data')
        .where('id', '=', pageId)
        .execute()),
      ...(await library.database
        .selectFrom('document_updates')
        .select('data')
        .where('document_id', '=', pageId)
        .execute()),
    ])
      ydoc.applyUpdate(data);
  }
  return async (id: string, text: string, type = 'paragraph') => {
    content.blocks[id] = {
      id,
      type,
      parentId: pageId,
      index: `a${Object.keys(content.blocks).length.toString().padStart(4, '0')}`,
      ...(type === 'paragraph' && { content: [{ type: 'text', text }] }),
    };
    const update = ydoc.update(richTextContentSchema, content);
    if (update)
      await library.documents.updateDocument(pageId, update, BODY_FORM);
  };
};

export const addFile = async (
  { app }: Device,
  library: LibraryWorkspace,
  parentId: string,
  text: string
) => {
  const id = generateId(IdType.File);
  const temp = app.path.tempFile(`${id}.txt`);
  fs.mkdirSync(path.dirname(temp), { recursive: true });
  fs.writeFileSync(temp, text);
  const now = new Date().toISOString();
  await app.database
    .insertInto('temp_files')
    .values({
      id: `temp-${id}`,
      name: 'note.txt',
      path: temp,
      size: text.length,
      subtype: 'other',
      mime_type: 'text/plain',
      extension: '.txt',
      created_at: now,
      opened_at: now,
    })
    .execute();
  await library.files.createFile(id, `temp-${id}`, parentId);
  return { id, path: library.paths.file(id, '.txt') };
};

export const countRows = async (
  library: LibraryWorkspace,
  table:
    | 'nodes'
    | 'mutations'
    | 'node_updates'
    | 'document_updates'
    | 'uploads'
    | 'library_trash_nodes'
    | 'library_trash_documents'
) =>
  Number(
    (
      await library.libraryDatabase
        .selectFrom(table)
        .select((eb) => eb.fn.countAll().as('count'))
        .executeTakeFirstOrThrow()
    ).count
  );
