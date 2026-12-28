import type {
  BrowserStoragePolicy,
  ServerBrowserStorage,
} from '@colanode/core';

export type ServerBrowserStorageMutationInput = {
  type: 'server.browser-storage.change';
  accountId: string;
  policy: BrowserStoragePolicy;
  expectedVersion: number;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'server.browser-storage.change': {
      input: ServerBrowserStorageMutationInput;
      output: ServerBrowserStorage;
    };
  }
}
