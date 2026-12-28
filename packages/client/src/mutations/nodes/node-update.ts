import { NodeAttributes } from '@colanode/core';

export type NodeUpdateMutationInput = {
  type: 'node.update';
  userId: string;
  nodeId: string;
  /** What `attributes` was made from. Only what differs from it is written. */
  before?: NodeAttributes;
  attributes: NodeAttributes;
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
