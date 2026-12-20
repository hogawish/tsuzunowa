import { EventBus } from '@colanode/client/lib';
import { MutationInput, MutationResult } from '@colanode/client/mutations';
import { QueryInput, QueryMap } from '@colanode/client/queries';
import { AppInitOutput, TempFile } from '@colanode/client/types';

interface SaveDialogOptions {
  name: string;
}

export type NodeVisit = { userId: string; pageId?: string; rootId?: string };
export type DocumentReadOutcome = 'hit' | 'noLocalEvidence' | 'miss' | 'pending' | 'error';

// Work that happens once has a stage; work that repeats has a span, because a
// stage keeps only the first time it happened. Spans carry how many rows and
// how long, never which rows.
export type RenderSpan =
  | 'nodes-initial'
  | 'nodes-initial-write'
  | 'subset-id'
  | 'subset-parent'
  | 'subset-type'
  | 'subset-other'
  | 'sidebar-expand';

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
      | 'nodes-initial-start'
      | 'nodes-initial-response'
      | 'nodes-initial-commit'
      | 'nodes-ready'
      | 'node-target-resolved'
      | 'node-ancestors-resolved'
      | 'sidebar-spaces-shown'
      | 'sidebar-children-shown'
  ) => void;
  recordRenderSpan?: (
    name: RenderSpan,
    data?: { durationMs?: number; rows?: number }
  ) => void;
  init: () => Promise<AppInitOutput>;
  reset: () => Promise<void>;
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
  }
}
