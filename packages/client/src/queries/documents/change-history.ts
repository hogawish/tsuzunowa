import type {
  HistoryBodyRange,
  HistoryBodyResponse,
  HistoryLostRange,
  HistoryResponse,
} from '@colanode/core';

export type ChangeHistoryQueryInput = {
  type: 'change.history';
  userId: string;
  nodeId: string;
  /** Go on after this entry. */
  before?: string;
};

export type ChangeHistoryBodyQueryInput = {
  type: 'change.history.body';
  userId: string;
  nodeId: string;
  range: HistoryBodyRange | HistoryLostRange;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'change.history': {
      input: ChangeHistoryQueryInput;
      output: HistoryResponse | null;
    };
    'change.history.body': {
      input: ChangeHistoryBodyQueryInput;
      output: HistoryBodyResponse | null;
    };
  }
}
