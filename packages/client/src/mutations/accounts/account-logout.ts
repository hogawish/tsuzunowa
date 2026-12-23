export type AccountLogoutMutationInput = {
  type: 'account.logout';
  accountId: string;
  requireSignedOut?: true;
};

export type AccountLogoutMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'account.logout': {
      input: AccountLogoutMutationInput;
      output: AccountLogoutMutationOutput;
    };
  }
}
