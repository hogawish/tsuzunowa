import { EventBus } from '@colanode/client/lib';
import { MutationInput, MutationResult } from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import type {
  LibraryBackup,
  LibraryCopies,
  LibraryHandoff,
  LibraryHandoffs,
  LibrarySize,
  LibrarySpace,
  LibraryTrashItem,
  RestoreTrashResult,
} from '@colanode/client/services';
import { AppInitOutput, TempFile } from '@colanode/client/types';
import type { ProviderProblem, ProviderPurpose } from '@colanode/core';
import type { LibraryMoves } from '@colanode/ui/lib/transfer/moves';

/** What comes back from the sign-in provider. */
export type ProviderAnswer =
  | { ticket: string; verifier: string }
  | { problem: ProviderProblem };

interface SaveDialogOptions {
  name: string;
}

export type NodeVisit = { userId: string; pageId?: string; rootId?: string };
export type DocumentReadOutcome =
  | 'hit'
  | 'noLocalEvidence'
  | 'miss'
  | 'pending'
  | 'error';

export type LibraryExportState = {
  exportedAt: string | null;
  /** Something new has not been written to a file for a while. */
  isDue: boolean;
  /** Why the automatic copies have failed for days. */
  copyProblem: LibraryCopies['failure'];
};

/** What can be done with the open library as a whole. */
export interface LibraryControls {
  /** Goes back to the list of libraries. */
  leave: () => Promise<void>;
  rename: (name: string) => Promise<void>;
  getExportState: () => Promise<LibraryExportState>;
  /** Asks where to, and answers null when the person changed their mind. */
  export: () => Promise<{ missing: number } | null>;
  getCopies: () => Promise<LibraryCopies>;
  /** Turns the automatic copies on or off. A due one is made right away. */
  setCopies: (isOn: boolean) => Promise<LibraryCopies>;
  /** Asks where to, and turns them on. Null when nothing was chosen. */
  chooseCopyFolder: () => Promise<LibraryCopies | null>;
  /**
   * Whether pages, or the whole library, can be moved to a server. Null without
   * the app for that, and otherwise why not, as far as that app has seen.
   */
  findReceiver: (isWhole?: boolean) => Promise<LibraryReceiver | null>;
  /** The list of servers in that app. */
  openServers: () => Promise<void>;
  /** Makes a page read-only, to be offered or abandoned next. */
  beginHandoff: (nodeId: string) => Promise<LibraryHandoff>;
  offerHandoff: (
    handoff: LibraryHandoff,
    file: { blob: Blob; nodeIds: readonly string[] }
  ) => Promise<void>;
  abandonHandoff: (id: string) => Promise<void>;
  /** Has no effect on one that has arrived. The next check tells. */
  cancelHandoff: (id: string) => Promise<void>;
  /** When all of the library has arrived, the page is loaded anew. */
  checkHandoffs: () => Promise<LibraryHandoffs>;
  /** How much there is in the library now. */
  measure: () => Promise<LibrarySize>;
  /** Says that all of it is to be moved. Nothing changes here by that. */
  askWorkspaceHandoff: () => Promise<string>;
  /** Makes all of it read-only, to be offered or abandoned next. */
  beginWorkspaceHandoff: (id: string) => Promise<LibrarySpace[]>;
  offerWorkspaceHandoff: (
    id: string,
    file: { blob: Blob; nodeIds: readonly string[] }
  ) => Promise<void>;
  abandonWorkspaceHandoff: (id: string) => Promise<void>;
  openServerApp: (handoffId: string) => Promise<void>;
  listBackups: () => Promise<LibraryBackup[]>;
  /** The page is loaded anew afterwards. */
  restoreBackup: (name: string) => Promise<void>;
  listTrash: () => Promise<LibraryTrashItem[]>;
  restoreFromTrash: (id: string) => Promise<RestoreTrashResult>;
  deleteFromTrash: (id: string) => Promise<void>;
  emptyTrash: () => Promise<void>;
}

export type LibraryReceiver = 'ready' | 'unopened' | 'outdated' | 'on-demand';

/** One workspace, as the list of the desktop app shows it. */
export type ShellWorkspace = {
  userId: string;
  id: string;
  name: string;
  unread: number;
  hasUnread: boolean;
};

/** The desktop app around a page, which draws the list of all workspaces. */
export interface AppShell {
  /** Opens the list at a point of this page. */
  openList: (at: { x: number; y: number }) => void;
  /** Says that the page has a button for the list, until it is called back. */
  hasButton: () => () => void;
}

/** The same for the page of a server. It learns nothing of what else is listed. */
export interface ServerShell extends AppShell {
  setWorkspaces?: (
    /** `null` while nobody is signed in. */
    workspaces: ShellWorkspace[] | null,
    canCreate: boolean,
    /** The person whose workspace is on the screen. */
    open: string | null
  ) => void;
  onOpen?: (call: (to: string) => void) => () => void;
}

export interface ColanodeWindowApi {
  recordNodeVisit?: (visit: NodeVisit) => void;
  recordDocumentRead?: (outcome: DocumentReadOutcome) => void;
  markRenderStage?: (
    stage:
      | 'provider-mounted'
      | 'preload-start'
      | 'preload-end'
      | 'provider-timeout'
      | 'provider-error'
      | 'document-loading'
      | 'document-read-error'
      | 'document-ready'
      | 'editor-commit'
  ) => void;
  init: () => Promise<AppInitOutput>;
  reset: () => Promise<void>;
  restart?: () => Promise<void>;
  /** Only while a library is open, in an app that has them. */
  library?: LibraryControls;
  executeMutation: <T extends MutationInput>(
    input: T
  ) => Promise<MutationResult<T>>;
  executeQuery: <T extends QueryInput>(
    input: T
  ) => Promise<QueryMap[T['type']]['output']>;
  executeQueryAndSubscribe: <T extends QueryInput>(
    key: string,
    input: T
  ) => Promise<QueryMap[T['type']]['output']>;
  unsubscribeQuery: (key: string) => Promise<void>;
  saveTempFile: (file: File) => Promise<TempFile>;
  openExternalUrl: (url: string) => Promise<void>;
  /** Desktop app: signs in with the person's own browser. */
  providerSignIn?: {
    prepare: () => Promise<{ id: string; challenge: string }>;
    open: (input: {
      id: string;
      startUrl: string;
      purpose: ProviderPurpose;
    }) => Promise<ProviderAnswer>;
    cancel: (id: string) => Promise<void>;
  };
  showItemInFolder: (path: string) => Promise<void>;
  showFileSaveDialog: (
    options: SaveDialogOptions
  ) => Promise<string | undefined>;
}

declare global {
  interface Window {
    colanode: ColanodeWindowApi;
    eventBus: EventBus;
    /** Only in the app that opens a server, next to a library. */
    tsuzunowaMoves?: LibraryMoves;
    /** Only in that app. */
    tsuzunowaShell?: ServerShell;
  }
}
