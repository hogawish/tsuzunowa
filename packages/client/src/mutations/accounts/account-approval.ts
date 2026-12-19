import { z } from 'zod/v4';
export const accountApprovalResult = z.object({
  accountId: z.string(),
  approvedAt: z.iso.datetime(),
  alreadyApproved: z.boolean(),
});
export type AccountApprovalMutationInput = {
  type: 'account.approval';
  operatorAccountId: string;
  targetAccountId: string;
};
export type AccountApprovalMutationOutput = z.infer<
  typeof accountApprovalResult
>;
declare module '@colanode/client/mutations' {
  interface MutationMap {
    'account.approval': {
      input: AccountApprovalMutationInput;
      output: AccountApprovalMutationOutput;
    };
  }
}
