export type AccountUnsentChangesQueryInput = {
  type: 'account.unsent.changes';
  accountId: string;
};

export type AccountUnsentChanges = {
  edits: number;
  files: number;
  /** Values the person has yet to choose or give up. */
  values: number;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'account.unsent.changes': {
      input: AccountUnsentChangesQueryInput;
      // Null when a workspace could not be read, so the count is unknown.
      output: AccountUnsentChanges | null;
    };
  }
}
