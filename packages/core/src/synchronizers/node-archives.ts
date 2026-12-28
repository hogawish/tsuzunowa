export type SyncNodeArchivesInput = {
  type: 'node.archives';
  rootId: string;
};

export type SyncNodeArchiveData = {
  nodeId: string;
  rootId: string;
  revision: string;
  /** Null once it has been restored. */
  archivedAt: string | null;
  archivedBy: string;
};

declare module '@colanode/core' {
  interface SynchronizerMap {
    'node.archives': {
      input: SyncNodeArchivesInput;
      data: SyncNodeArchiveData;
    };
  }
}
