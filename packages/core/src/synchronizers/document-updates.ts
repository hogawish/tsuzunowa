import { UpdateMergeMetadata } from '@colanode/core/types/crdt';

export type SyncDocumentUpdatesInput = {
  type: 'document.updates';
  rootId: string;
  /** Set by devices that read `node.archives`. Leaves out what is archived. */
  archives?: true;
};

export type SyncOpenDocumentUpdatesInput = {
  type: 'document.scoped.updates';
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
    'document.updates': {
      input: SyncDocumentUpdatesInput;
      data: SyncDocumentUpdateData;
    };
  }
}
