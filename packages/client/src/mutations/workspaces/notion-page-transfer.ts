import type {
  NotionPageTransferRequest,
  NotionPageTransferResult,
} from '@colanode/core';

export type NotionPageTransferInput = {
  type: 'notion.page-transfer';
  userId: string;
  pageId: string;
} & NotionPageTransferRequest;

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'notion.page-transfer': {
      input: NotionPageTransferInput;
      output: NotionPageTransferResult;
    };
  }
}
