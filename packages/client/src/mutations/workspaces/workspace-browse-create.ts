export type WorkspaceBrowseCreateInput = {
  type: 'workspace.browse.create';
  userId: string;
  parentId: string;
  nodeId: string;
  kind: 'page' | 'record';
  name: string;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.browse.create': {
      input: WorkspaceBrowseCreateInput;
      output: { nodeId: string };
    };
  }
}
