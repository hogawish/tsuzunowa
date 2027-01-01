export type NodeDuplicatePrepareMutationInput = {
  type: 'node.duplicate.prepare';
  userId: string;
  /** The records that are about to be copied, no more than fit in one request. */
  nodeIds: string[];
};

export type NodeDuplicatePrepareMutationOutput = {
  /** The server takes no more requests for this many milliseconds. */
  waitFor: number;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.duplicate.prepare': {
      input: NodeDuplicatePrepareMutationInput;
      output: NodeDuplicatePrepareMutationOutput;
    };
  }
}
