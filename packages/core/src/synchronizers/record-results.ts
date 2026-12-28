import type { StoredResults } from '../lib/rollups';

export type SyncRecordResultsInput = {
  type: 'record.results';
  rootId: string;
};

export type SyncRecordResultsData =
  | { type: 'result'; recordId: string; rootId: string; data: StoredResults }
  | {
      /** Every change up to these revisions is in the results sent before. */
      type: 'progress';
      rootId: string;
      nodeRevision: string;
      tombstoneRevision: string;
    };

declare module '@colanode/core' {
  interface SynchronizerMap {
    'record.results': {
      input: SyncRecordResultsInput;
      data: SyncRecordResultsData;
    };
  }
}
