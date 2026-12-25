import { eventBus } from '@colanode/client/lib';
import {
  AppService,
  LibraryService,
  LibraryWorkspace,
} from '@colanode/client/services';
import { TempFile } from '@colanode/client/types';
import {
  extractFileSubtype,
  generateId,
  IdType,
  readOpenableUrl,
} from '@colanode/core';
import { TauriFileSystem } from '@colanode/tauri/services/file-system';
import { invoke } from '@colanode/tauri/services/host';
import { TauriKyselyService } from '@colanode/tauri/services/kysely-service';
import { TauriLibraryStorage } from '@colanode/tauri/services/library-storage';
import { TauriPathService } from '@colanode/tauri/services/path-service';

import emojisUrl from '../../../../assets/emojis/emojis.db?url';
import iconsUrl from '../../../../assets/icons/icons.db?url';

/** The library that was open last, which is opened again at the next start. */
const LAST = ['app', 'library'] as const;

export type LibraryApp = {
  libraries: LibraryService;
  /** The one that is open, or why the last one could not be opened. */
  opened: LibraryWorkspace | null;
  failure: unknown;
  /**
   * Opens one library in place of another. The page is loaded anew, so that
   * nothing of the one before can stay on the screen or in memory.
   */
  enter: (id: string) => Promise<void>;
};

export const startApp = async (): Promise<LibraryApp> => {
  const fs = new TauriFileSystem(invoke);
  const path = new TauriPathService(await invoke<string>('data_folder'), {
    emojis: nameOf(emojisUrl),
    icons: nameOf(iconsUrl),
  });
  const app = new AppService(
    { type: 'desktop', platform: navigator.userAgent },
    fs,
    new TauriKyselyService(invoke),
    path
  );
  await fs.makeDirectory(path.app);
  await Promise.all([
    unpack(fs, emojisUrl, path.emojisDatabase),
    unpack(fs, iconsUrl, path.iconsDatabase),
    app.init(),
  ]);

  const libraries = new LibraryService(
    app,
    new TauriLibraryStorage(invoke, fs, path)
  );
  const reload = async () => {
    // The tabs lead to pages of the library that was open.
    await app.database.updateTable('tabs').set({ location: '/' }).execute();
    await libraries.closeAll();
    window.location.reload();
  };
  const enter = async (id: string) => {
    await app.metadata.set(...LAST, id);
    await reload();
  };

  window.eventBus = eventBus;
  window.colanode = {
    init: async () => 'success',
    reset: async () => {
      throw new Error('Libraries are not reset.');
    },
    leaveLibrary: async () => {
      await app.metadata.delete(...LAST);
      await reload();
    },
    executeMutation: (input) => app.mediator.executeMutation(input),
    executeQuery: (input) => app.mediator.executeQuery(input),
    executeQueryAndSubscribe: (key, input) =>
      app.mediator.executeQueryAndSubscribe(key, 'main', input),
    unsubscribeQuery: async (key) => app.mediator.unsubscribeQuery(key, 'main'),
    saveTempFile: (file) => saveTempFile(app, file),
    openExternalUrl: async (address) => {
      const url = readOpenableUrl(address);
      if (url) await invoke('open_url', { url });
    },
    showItemInFolder: async () => {},
    showFileSaveDialog: async () => undefined,
  };

  const last = await app.metadata.get(...LAST);
  let opened: LibraryWorkspace | null = null;
  let failure: unknown;
  if (last) {
    try {
      opened = await libraries.open(JSON.parse(last.value) as string);
    } catch (error) {
      failure = error;
    }
  }
  return { libraries, opened, failure, enter };
};

const nameOf = (url: string) => url.split('/').pop()!;

/** SQLite reads these from the disk, where the page cannot be read from. */
const unpack = async (fs: TauriFileSystem, url: string, target: string) => {
  // The name changes with the contents, so one that is there is up to date.
  if (await fs.exists(target)) return;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not read ${url}.`);
  await fs.write(
    target,
    new Uint8Array(await response.arrayBuffer()),
    'replace'
  );
};

const saveTempFile = async (app: AppService, file: File): Promise<TempFile> => {
  const id = generateId(IdType.TempFile);
  const extension = app.path.extension(file.name);
  const stored = {
    id,
    name: file.name,
    size: file.size,
    mimeType: file.type,
    subtype: extractFileSubtype(file.type),
    extension,
    path: app.path.tempFile(id + extension),
  };
  await app.fs.writeFile(stored.path, new Uint8Array(await file.arrayBuffer()));
  await app.mediator.executeMutation({ type: 'temp.file.create', ...stored });
  const url = await app.fs.url(stored.path);
  if (!url) throw new Error('Failed to save temp file');
  return { ...stored, url };
};
