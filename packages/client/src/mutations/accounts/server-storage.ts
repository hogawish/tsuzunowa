import type { StorageRule } from '@colanode/core';

export type ServerStorageMutationInput = {
  type: 'server.storage.change';
  accountId: string;
} & (
  | {
      operation: 'save';
      enabled: boolean;
      rules: StorageRule[];
      expectedVersion: number;
    }
  | {
      operation: 'register' | 'confirm' | 'check' | 'repair' | 'resume';
      storageId: string;
    }
);

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'server.storage.change': {
      input: ServerStorageMutationInput;
      output: { success: true };
    };
  }
}
