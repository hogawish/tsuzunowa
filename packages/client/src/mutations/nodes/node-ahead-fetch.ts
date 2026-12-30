export type NodeAheadFetchMutationInput = {
  type: 'node.ahead.fetch';
  userId: string;
  nodeId: string;
};

/**
 * `ready`: the server answered, and what it gave is on this device.
 * `skipped`: no space is being read here for the first time, so there is
 * nothing to be ahead of.
 * `failed`: no answer, or not one that can be used yet. It may be asked again.
 */
export type NodeAheadFetchMutationOutput = {
  status: 'ready' | 'skipped' | 'failed';
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.ahead.fetch': {
      input: NodeAheadFetchMutationInput;
      output: NodeAheadFetchMutationOutput;
    };
  }
}
