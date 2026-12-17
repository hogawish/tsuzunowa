import type { AccountPasswordChangeInput } from '@colanode/core';

export type AccountPasswordChangeMutationInput = AccountPasswordChangeInput & {
  type: 'account.password.change';
  accountId: string;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'account.password.change': {
      input: AccountPasswordChangeMutationInput;
      output: { success: true };
    };
  }
}
