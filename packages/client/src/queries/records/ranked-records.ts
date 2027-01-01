import type { IR } from '@tanstack/db';

import type { LocalRecordNode } from '@colanode/client/types';
import type {
  DatabaseViewSortAttributes,
  FieldAttributes,
} from '@colanode/core';

export type RankedRecordsQueryInput = {
  type: 'record.ranked.list';
  userId: string;
  databaseId: string;
  predicate: IR.BasicExpression<boolean>;
  sorts: DatabaseViewSortAttributes[];
  fields: FieldAttributes[];
  limit: number;
  keyword?: string;
  manualOrder?: readonly string[];
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'record.ranked.ids': {
      input: { type: 'record.ranked.ids'; query: RankedRecordsQueryInput };
      output: string[];
    };
    'record.ranked.list': {
      input: RankedRecordsQueryInput;
      output: LocalRecordNode[];
    };
  }
}
