import { UpdateMergeMetadata } from '@colanode/core/types/crdt';

/**
 * Bodies are asked for under a name that says which form of them an app reads,
 * see `BODY_FORM`. The names without `text` are those of the versions that do
 * not know blocks holding a text: they get what came before the first of those.
 */
export type SyncDocumentUpdatesInput = {
  type: 'document.updates' | 'document.updates.text';
  rootId: string;
  /** Set by devices that read `node.archives`. Leaves out what is archived. */
  archives?: true;
};

export type SyncOpenDocumentUpdatesInput = {
  type: 'document.scoped.updates' | 'document.scoped.updates.text';
  rootId: string;
  documentId: string;
};

export type SyncDocumentUpdateData = {
  id: string;
  documentId: string;
  data: string;
  revision: string;
  createdBy: string;
  createdAt: string;
  mergedUpdates: UpdateMergeMetadata[] | null | undefined;
};

export type SyncRecordActivityInput = {
  type: 'record.activity';
  rootId: string;
};

export type SyncRecordActivityData = {
  nodeId: string;
  revision: string;
  updatedAt: string;
  updatedBy: string;
};

export const isOpenDocumentInput = (input: {
  type: string;
}): input is SyncOpenDocumentUpdatesInput =>
  input.type === 'document.scoped.updates' ||
  input.type === 'document.scoped.updates.text';

export const readsBlockText = (input: { type: string }): boolean =>
  input.type === 'document.updates.text' ||
  input.type === 'document.scoped.updates.text';

declare module '@colanode/core' {
  interface SynchronizerMap {
    'record.activity': {
      input: SyncRecordActivityInput;
      data: SyncRecordActivityData;
    };
    'document.scoped.updates': {
      input: SyncOpenDocumentUpdatesInput;
      data: SyncDocumentUpdateData;
    };
    'document.scoped.updates.text': {
      input: SyncOpenDocumentUpdatesInput;
      data: SyncDocumentUpdateData;
    };
    'document.updates.text': {
      input: SyncDocumentUpdatesInput;
      data: SyncDocumentUpdateData;
    };
    'document.updates': {
      input: SyncDocumentUpdatesInput;
      data: SyncDocumentUpdateData;
    };
  }
}
