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
      operation: 'register' | 'check' | 'repair';
      storageId: string;
    }
  | {
      operation: 'resume';
      storageId: string;
      /** What the person says about the server that wrote until now. */
      originalCannotWrite: boolean;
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
