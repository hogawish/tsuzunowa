import type { ServerNotice } from '@colanode/core';

export type ServerNoticeMutationInput = {
  type: 'server.notice.change';
  accountId: string;
  message: string;
  tone: ServerNotice['tone'];
  expectedVersion: number;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'server.notice.change': {
      input: ServerNoticeMutationInput;
      output: ServerNotice;
    };
  }
}
