import { EventBus } from '@colanode/client/lib';
import { MutationInput, MutationResult } from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import { AppInitOutput, TempFile } from '@colanode/client/types';
import type { LibraryMoves } from '@colanode/ui/lib/transfer/moves';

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
  }
}
