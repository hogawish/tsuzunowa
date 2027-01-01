import type { AccountProof } from '@colanode/core';

export type ServerOperatorChangeMutationInput = {
  type: 'server-operator.change';
  accountId: string;
  action: 'add' | 'remove';
  targetAccountId: string;
} & AccountProof;

/** Tells the server that this operator opened Server administration. */
export type ServerOperatorOpenedMutationInput = {
  type: 'server-operator.opened';
  accountId: string;
};

export type ServerOperatorMutationOutput = { success: boolean };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'server-operator.change': {
      input: ServerOperatorChangeMutationInput;
      output: ServerOperatorMutationOutput;
    };
    'server-operator.opened': {
      input: ServerOperatorOpenedMutationInput;
      output: ServerOperatorMutationOutput;
    };
  }
}
