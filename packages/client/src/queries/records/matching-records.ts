import type { LocalRecordNode } from '@colanode/client/types';

import type { RankedRecordsQueryInput } from './ranked-records';

/** Every row that fits the filter and the search of a view, in no page size. */
export type MatchingRecordsQueryInput = {
  type: 'record.matching.list';
} & Pick<
  RankedRecordsQueryInput,
  'userId' | 'databaseId' | 'predicate' | 'fields' | 'keyword'
>;

/** Enough to name a row and to tell whether somebody may change it. */
export type MatchingRecord = Pick<
  LocalRecordNode,
  'id' | 'name' | 'createdBy' | 'locked'
>;

declare module '@colanode/client/queries' {
  interface QueryMap {
    'record.matching.list': {
      input: MatchingRecordsQueryInput;
      output: MatchingRecord[];
    };
  }
}
