export type RollupPendingQueryInput = {
  type: 'record.rollup.pending';
  userId: string;
  databaseId: string;
  fieldIds: string[];
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'record.rollup.pending': {
      input: RollupPendingQueryInput;
      output: boolean;
    };
  }
}
