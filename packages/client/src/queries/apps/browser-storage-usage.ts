import { BrowserStorageUsage } from '@colanode/client/types/storage';

export type BrowserStorageUsageQueryInput = {
  type: 'browser.storage.usage';
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'browser.storage.usage': {
      input: BrowserStorageUsageQueryInput;
      output: BrowserStorageUsage;
    };
  }
}
