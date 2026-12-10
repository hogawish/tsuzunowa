export type BrowsePinMutationInput = {
  type: 'workspace.browse.pin';
  userId: string;
  nodeId: string;
  pinned: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.browse.pin': {
      input: BrowsePinMutationInput;
      output: { pinned: boolean };
    };
  }
}
