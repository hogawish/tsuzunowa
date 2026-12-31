import {
  LibraryService,
  LibraryTrash,
  LibraryWorkspace,
} from '@colanode/client/services';
import { Invoke } from '@colanode/tauri/services/host';
import type { KnownServer } from '@colanode/tauri/services/start';
import type { LibraryControls } from '@colanode/ui/window';

/** Where to save a file. Undefined when the person changes their mind. */
export const chooseSave = async (
  invoke: Invoke,
  name: string,
  library = false
): Promise<string | undefined> => {
  // Windows refuses these, and the dialog would come up without a name.
  const allowed = name.replace(/[<>:"/\\|?*]/g, '_');
  const path = await invoke<string | null>('choose_save', {
    name: allowed,
    library,
  });
  return path ?? undefined;
};

export const createLibraryControls = (
  invoke: Invoke,
  libraries: LibraryService,
  getOpen: () => LibraryWorkspace | null,
  /** Loads the page anew, on the open library or on the list. */
  reload: (id: string | null) => Promise<void>,
  /** Keeps what went wrong for the page that is loaded next. */
  remember: (error: unknown) => void
): LibraryControls => {
  const current = () => {
    const library = getOpen();
    if (!library) throw new Error('No library is open.');
    return library;
  };
  const id = () => current().workspaceId;
  const trash = (): LibraryTrash => current().trash;

  return {
    leave: () => reload(null),
    rename: (name) => libraries.rename(id(), name),
    getExportState: async () => ({
      exportedAt:
        (await libraries.list()).find((library) => library.id === id())
          ?.exportedAt ?? null,
      isDue: await libraries.needsExport(id()),
      copyProblem: await libraries.getCopyProblem(id()),
    }),
    getCopies: () => libraries.getCopies(id()),
    setCopies: async (isOn) => {
      const { folder } = await libraries.getCopies(id());
      return libraries.setCopies(id(), { isOn, folder });
    },
    chooseCopyFolder: async () => {
      const folder = await invoke<string | null>('choose_folder');
      return folder ? libraries.setCopies(id(), { isOn: true, folder }) : null;
    },
    export: async () => {
      const day = new Date().toLocaleDateString('sv');
      const name = `${current().workspace.name} ${day}.zip`;
      const target = await chooseSave(invoke, name, true);
      if (!target) return null;
      const { missing } = await libraries.export(id(), target);
      return { missing: missing.length };
    },
    findReceiver: async (isWhole) => {
      if (!(await invoke<boolean>('server_app_exists'))) return null;
      const servers = await invoke<KnownServer[]>('servers_list');
      const seen = servers.map(({ receives, workspaces }) =>
        isWhole && receives === 'yes' && !workspaces ? 'outdated' : receives
      );
      const has = (receives: KnownServer['receives']) =>
        seen.includes(receives);
      if (has('yes')) return 'ready';
      if (servers.length === 0 || has(null)) return 'unopened';
      return has('outdated') ? 'outdated' : 'on-demand';
    },
    openServers: () => invoke('server_open', { id: null }),
    beginHandoff: (nodeId) => libraries.beginHandoff(id(), nodeId),
    offerHandoff: (handoff, file) =>
      libraries.offerHandoff(id(), handoff, file),
    abandonHandoff: (handoff) => libraries.abandonHandoff(id(), handoff),
    cancelHandoff: async (handoff) => {
      // It takes back what it wrote, and would otherwise do so only when a
      // person opens that server the next time.
      if (await libraries.cancelHandoff(handoff))
        await invoke('server_app_open', { id: handoff }).catch(() => {});
    },
    checkHandoffs: async () => {
      const found = await libraries.checkHandoffs(id());
      if (found.workspaceEnd?.outcome !== 'received') return found;
      // It is closed, and in the trash of the first screen. This page goes, so
      // nothing in it is to go on from here.
      await reload(null);
      return new Promise<never>(() => {});
    },
    measure: () => libraries.measure(id()),
    askWorkspaceHandoff: () => libraries.askHandoff(id()),
    beginWorkspaceHandoff: (handoff) =>
      libraries.beginWorkspaceHandoff(id(), handoff),
    offerWorkspaceHandoff: (handoff, file) =>
      libraries.offerWorkspaceHandoff(id(), handoff, file),
    abandonWorkspaceHandoff: (handoff) =>
      libraries.abandonWorkspaceHandoff(id(), handoff),
    openServerApp: (handoff) => invoke('server_app_open', { id: handoff }),
    listBackups: () => libraries.listBackups(id()),
    restoreBackup: async (name) => {
      const library = id();
      try {
        await libraries.restoreBackup(library, name);
      } catch (error) {
        remember(error);
      }
      // It was closed on the way, and the page cannot go on without it.
      await reload(library);
    },
    listTrash: () => trash().list(),
    restoreFromTrash: (item) => trash().restore(item),
    deleteFromTrash: async (item) => void (await trash().delete(item)),
    emptyTrash: async () => void (await trash().empty()),
  };
};
