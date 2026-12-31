export type CreationCapabilityQueryInput = {
  type: 'creation.capability';
  accountId: string;
  userId?: string;
  management?: true;
  detail?: true;
};

export type WorkspaceCreationCapability = {
  createWorkspace: boolean;
  /** The server takes requests from people who may not create one. */
  requestWorkspace?: boolean;
  personalWorkspace?: { used: number; limit: number };
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'creation.capability': {
      input: CreationCapabilityQueryInput;
      output: boolean | WorkspaceCreationCapability;
    };
  }
}
