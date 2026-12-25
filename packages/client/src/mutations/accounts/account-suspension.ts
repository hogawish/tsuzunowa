export type AccountSuspensionMutationInput = {
  type: 'account.suspension';
  operatorAccountId: string;
  targetAccountId: string;
  action: 'suspend' | 'resume';
  /** The person has been told which Workspaces lose their only owner. */
  confirmOnlyOwner?: boolean;
};

export type AccountSuspensionMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'account.suspension': {
      input: AccountSuspensionMutationInput;
      output: AccountSuspensionMutationOutput;
    };
  }
}
