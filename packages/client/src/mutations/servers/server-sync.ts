export type ServerSyncMutationInput = {
  type: 'server.sync';
  domain: string;
  /** Fetches even when the server was synced within the last minute. */
  force?: boolean;
};

export type ServerSyncMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'server.sync': {
      input: ServerSyncMutationInput;
      output: ServerSyncMutationOutput;
    };
  }
}
