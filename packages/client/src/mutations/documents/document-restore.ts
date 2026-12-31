import type { HistoryBodyRange, HistoryLostRange } from '@colanode/core';

/** Puts back what one entry of the history changed in the body. */
export type DocumentRestoreMutationInput = {
  type: 'document.restore';
  userId: string;
  nodeId: string;
  range: HistoryBodyRange | HistoryLostRange;
};

export type DocumentRestoreMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'document.restore': {
      input: DocumentRestoreMutationInput;
      output: DocumentRestoreMutationOutput;
    };
  }
}
