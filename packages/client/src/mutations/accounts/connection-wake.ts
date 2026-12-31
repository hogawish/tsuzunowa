/** A sign that a lost connection to the servers should be tried right away. */
export type ConnectionWakeMutationInput = {
  type: 'connection.wake';
  reason: 'online' | 'shown';
};

export type ConnectionWakeMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'connection.wake': {
      input: ConnectionWakeMutationInput;
      output: ConnectionWakeMutationOutput;
    };
  }
}
