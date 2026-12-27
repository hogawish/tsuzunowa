import type {
  ServerStorageOverview,
  StorageRule,
  StorageRulePreview,
} from '@colanode/core';

export type ServerStorageQueryInput = {
  type: 'server.storage';
  accountId: string;
};
export type ServerStoragePreviewQueryInput = {
  type: 'server.storage.preview';
  accountId: string;
  rules: StorageRule[];
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'server.storage': {
      input: ServerStorageQueryInput;
      output: ServerStorageOverview;
    };
    'server.storage.preview': {
      input: ServerStoragePreviewQueryInput;
      output: StorageRulePreview;
    };
  }
}
