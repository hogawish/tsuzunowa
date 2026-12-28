import type { RollupResults } from '@colanode/core';

export type RollupListQueryInput = {
  type: 'record.rollup.list';
  userId: string;
  databaseId: string;
  recordIds: string[];
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'record.rollup.list': {
      input: RollupListQueryInput;
      output: RollupResults;
    };
  }
}
