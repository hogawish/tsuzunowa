import type { DocumentHistoryResponse } from '@colanode/core';

export type DocumentHistoryQueryInput = {
  type: 'document.history';
  userId: string;
  nodeId: string;
  selection: { before?: string } | { from: string; to: string };
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'document.history': {
      input: DocumentHistoryQueryInput;
      output: DocumentHistoryResponse | null;
    };
  }
}
