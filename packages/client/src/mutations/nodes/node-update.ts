import { NodeAttributes } from '@colanode/core';

export type NodeUpdateMutationInput = {
  type: 'node.update';
  userId: string;
  nodeId: string;
  /** What `attributes` was made from. Only what differs from it is written. */
  before?: NodeAttributes;
  attributes: NodeAttributes;
  /**
   * For a write that was begun at this time and may have been made already. It
   * is only made when nobody else has changed the node since, and where the
   * values are still those of `before`.
   */
  unlessChangedSince?: string;
};

export type NodeUpdateMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.update': {
      input: NodeUpdateMutationInput;
      output: NodeUpdateMutationOutput;
    };
  }
}
