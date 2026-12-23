import type { DatabaseAheadRows } from '@colanode/core';

export type DatabaseAheadFetchMutationInput = {
  type: 'database.ahead.fetch';
  userId: string;
  databaseId: string;
  /** The space the database is in, when it is already known here. */
  rootId?: string;
  definition?: { viewId?: string };
  rows?: DatabaseAheadRows;
};

/**
 * `ready`: what was asked for is on this device, as far as it fits.
 * `skipped`: the space has been read here before, so its stream is enough.
 * `failed`: no answer. What was asked for arrives with the stream.
 */
export type DatabaseAheadFetchMutationOutput = {
  status: 'ready' | 'skipped' | 'failed';
  rowCount: number;
  hasMore: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'database.ahead.fetch': {
      input: DatabaseAheadFetchMutationInput;
      output: DatabaseAheadFetchMutationOutput;
    };
  }
}
