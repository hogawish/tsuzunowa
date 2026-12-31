import type {
  AccountProof,
  ProviderActivationInput,
  ProviderConfirmInput,
  ProviderDisconnectInput,
  ProviderPolicyInput,
  ProviderRequestApproval,
  ProviderTicketInput,
} from '@colanode/core';

/** What a person or a server operator does with the sign-in provider. */
export type SignInProviderChange =
  | ({ action: 'draft' } & ProviderActivationInput)
  | ({ action: 'activate' } & ProviderTicketInput)
  | ({ action: 'policy' } & ProviderPolicyInput)
  | ({ action: 'disconnect' } & ProviderDisconnectInput)
  | ({ action: 'approve' } & ProviderRequestApproval)
  | { action: 'decline'; id: string }
  | ({ action: 'link' } & ProviderTicketInput &
      Pick<AccountProof, 'currentPassword' | 'googleCode'>);

export type SignInProviderChangeMutationInput = {
  type: 'sign-in-provider.change';
  accountId: string;
  change: SignInProviderChange;
};

export type SignInProviderConfirmMutationInput = {
  type: 'sign-in-provider.confirm';
  accountId: string;
} & ProviderConfirmInput;

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'sign-in-provider.change': {
      input: SignInProviderChangeMutationInput;
      output: { success: boolean };
    };
    'sign-in-provider.confirm': {
      input: SignInProviderConfirmMutationInput;
      output: { providerConfirmation: string };
    };
  }
}
