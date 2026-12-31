import { eventBus } from '@colanode/client/lib';
import {
  AppService,
  LibraryError,
  LibraryErrorCode,
  LibraryManifest,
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
import { type Colors, showColors } from '@colanode/tauri/services/colors';
import { TauriFileSystem } from '@colanode/tauri/services/file-system';
import { invoke } from '@colanode/tauri/services/host';
import { TauriKyselyService } from '@colanode/tauri/services/kysely-service';
import {
  chooseSave,
  createLibraryControls,
} from '@colanode/tauri/services/library-controls';
import { TauriLibraryStorage } from '@colanode/tauri/services/library-storage';
import { TauriPathService } from '@colanode/tauri/services/path-service';
import { deviceWorkspace } from '@colanode/ui/lib/workspace-names';

import emojisUrl from '../../../../assets/emojis/emojis.db?url';
import iconsUrl from '../../../../assets/icons/icons.db?url';

/** The library that was open last, which is opened again at the next start. */
const LAST = ['app', 'library'] as const;
/** What went wrong just before the page was loaded anew. */
const FAILURE = 'library.failure';
/** Not while the library is still coming up, and then often enough. */
const FIRST_COPY_AFTER = 60_000;
const COPY_CHECK_EVERY = 3_600_000;

/** A server that a person added. */
export type KnownServer = {
  id: string;
  origin: string;
  receives: 'yes' | 'outdated' | 'on-demand' | null;
  /** Whether it takes a whole workspace as well. */
  workspaces: boolean;
};

export type LibraryApp = {
  libraries: LibraryService;
  /** The one that is open, or why the last one could not be opened. */
  opened: LibraryWorkspace | null;
  failure: unknown;
  /** Whether a link led here, to create one. */
  isAsked: boolean;
  /** The id of the one that could not be opened. */
  failedId: string | null;
  /**
   * Opens one library in place of another. The page is loaded anew, so that
   * nothing of the one before can stay on the screen or in memory.
   */
  enter: (id: string) => Promise<void>;
  /** Asks for a folder to copy to every day. */
  chooseFolder: () => Promise<string | null>;
  /** Asks for an exported file. Null when the person changed their mind. */
  chooseLibrary: () => Promise<string | null>;
  restore: (source: string, replace: boolean) => Promise<LibraryManifest>;
  listServers: () => Promise<KnownServer[]>;
  /** Shows it in this window. Without an id, the dialog with the servers. */
  openServer: (id?: string) => Promise<void>;
  colors: Colors;
  chooseColors: (id: string) => Promise<void>;
};

/** Where the list of workspaces, or a link, sends this page. */
type Next =
  | { kind: 'create' }
  | { kind: 'manage' }
  | { kind: 'library'; id: string }
  | null;

export const startApp = async (): Promise<LibraryApp> => {
  const colors = await invoke<Colors>('colors');
  showColors(colors);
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
  const reload = async (id: string | null) => {
    if (id) await app.metadata.set(...LAST, id);
    else await app.metadata.delete(...LAST);
    await leave();
  };
  const leave = async () => {
    // The tabs lead to pages of the library that was open.
    await app.database.updateTable('tabs').set({ location: '/' }).execute();
    await libraries.closeAll();
    window.location.reload();
  };
  let opened: LibraryWorkspace | null = null;
  const ready = () =>
    invoke('place_ready', { library: opened?.workspaceId ?? null }).catch(
      (error) => console.error('The window could not be marked.', error)
    );

  window.eventBus = eventBus;
  window.colanode = {
    init: async () => 'success',
    reset: async () => {
      throw new Error('Libraries are not reset.');
    },
    library: createLibraryControls(
      invoke,
      libraries,
      () => opened,
      reload,
      (error) => {
        const code = error instanceof LibraryError ? error.code : '';
        sessionStorage.setItem(FAILURE, code);
      }
    ),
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
    showFileSaveDialog: ({ name }) => chooseSave(invoke, name),
  };

  window.tsuzunowaShell = {
    openList: (at) => void invoke('list_open', at),
    hasButton: () => () => {},
  };

  const next = await invoke<Next>('place_next', { take: true });
  if (next?.kind === 'library') await app.metadata.set(...LAST, next.id);
  if (next?.kind === 'manage') await app.metadata.delete(...LAST);
  const isAsked = next?.kind === 'create';
  const last = isAsked ? null : await app.metadata.get(...LAST);
  let lastId = last ? (JSON.parse(last.value) as string) : null;
  // It was moved to a server just before the app stopped.
  if (lastId && (await libraries.isMoved(lastId))) lastId = null;
  let failure = readFailure();
  if (lastId && !failure) {
    try {
      opened = await libraries.open(lastId);
    } catch (error) {
      failure = error;
    }
  }
  if (opened) document.title = `${deviceWorkspace.one} · Tsuzunowa`;
  await ready();
  const go = async () => {
    const next = await invoke<Next>('place_next', { take: false });
    if (!next) return;
    if (next.kind === 'library' && next.id === opened?.workspaceId) {
      await invoke('place_next', { take: true });
      return ready();
    }
    // It is taken when the page comes up again.
    await leave();
  };
  const listen = () =>
    void go().catch((error) =>
      console.error('Could not go to another workspace.', error)
    );
  window.addEventListener('tsuzunowa:go', listen);
  // It may have come while nobody listened yet.
  listen();
  if (opened) {
    const { workspaceId } = opened;
    const check = () => void libraries.copyIfDue(workspaceId);
    setTimeout(check, FIRST_COPY_AFTER);
    setInterval(check, COPY_CHECK_EVERY);
  }
  return {
    libraries,
    opened,
    failure,
    isAsked,
    failedId: failure ? lastId : null,
    enter: reload,
    chooseFolder: () => invoke<string | null>('choose_folder'),
    chooseLibrary: () => invoke<string | null>('choose_library'),
    restore: (source, replace) => libraries.restore(source, replace),
    listServers: () => invoke<KnownServer[]>('servers_list'),
    colors,
    chooseColors: async (id) => {
      await invoke('colors_choose', { id });
      showColors(await invoke<Colors>('colors'));
    },
    openServer: (id) => invoke('server_open', { id: id ?? null }),
  };
};

const readFailure = (): unknown => {
  const code = sessionStorage.getItem(FAILURE);
  sessionStorage.removeItem(FAILURE);
  return code === null
    ? undefined
    : new LibraryError(code as LibraryErrorCode, 'The copy was not used.');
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
