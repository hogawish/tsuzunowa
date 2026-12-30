import { UpdateMergeMetadata } from '@colanode/core';

export type SyncNodeUpdatesInput = {
  type: 'node.updates';
  rootId: string;
  /**
   * Leaves out what happened to files up to this revision. The device asks
   * for those files when something that shows them is opened.
   */
  filesAfter?: string;
  /** Set by devices that read `node.archives`. Leaves out what is archived. */
  archives?: true;
};

export type SyncNodeUpdateData = {
  id: string;
  nodeId: string;
  rootId: string;
  workspaceId: string;
  revision: string;
  hasDocument?: boolean;
  data: string;
  createdAt: string;
  createdBy: string;
  mergedUpdates: UpdateMergeMetadata[] | null | undefined;
};

declare module '@colanode/core' {
  interface SynchronizerMap {
    'node.updates': {
      input: SyncNodeUpdatesInput;
      data: SyncNodeUpdateData;
    };
  }
}
