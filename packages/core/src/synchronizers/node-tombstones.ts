export type SyncNodeTombstonesInput = {
  type: 'node.tombstones';
  rootId: string;
  // Set by devices that know `movedToRootId`.
  moves?: true;
};

export type SyncNodeTombstoneData = {
  id: string;
  rootId: string;
  workspaceId: string;
  deletedBy: string;
  deletedAt: string;
  revision: string;
  // The node's last revision in this root. An older update is out of date.
  nodeRevision?: string | null;
  // Where the node is now. Left out for a user who may not read that root,
  // to whom it is simply gone.
  movedToRootId?: string;
};

declare module '@colanode/core' {
  interface SynchronizerMap {
    'node.tombstones': {
      input: SyncNodeTombstonesInput;
      data: SyncNodeTombstoneData;
    };
  }
}
