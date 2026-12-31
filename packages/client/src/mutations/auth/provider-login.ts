import type {
  ProviderLinkInput,
  ProviderSignInOutput,
  ProviderTicketInput,
} from '@colanode/core';

export type ProviderLoginMutationInput = {
  type: 'provider.login';
  server: string;
  /** Set to sign in again on an account that this device already has. */
  accountId?: string;
  proof:
    | ({ type: 'ticket' } & ProviderTicketInput)
    | ({ type: 'link' } & ProviderLinkInput)
    /** The link that a command on the server prints. */
    | { type: 'operator-link'; token: string };
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'provider.login': {
      input: ProviderLoginMutationInput;
      output: ProviderSignInOutput;
    };
  }
}
