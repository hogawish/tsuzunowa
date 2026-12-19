import { z } from 'zod/v4';

export const accountApprovalPage = z.object({
  enabled: z.boolean(),
  count: z.number().int().nonnegative(),
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.email(),
      created_at: z.iso.datetime(),
      updated_at: z.iso.datetime().nullable(),
      memberships: z.array(
        z.object({
          workspaceId: z.string(),
          name: z.string(),
          role: z.string(),
        })
      ),
    })
  ),
  nextCursor: z.string().nullable(),
});
export const accountApprovalHistory = z.object({
  items: z.array(
    z.object({
      target_account_id: z.string(),
      target_name: z.string().nullable(),
      approved_by: z.string(),
      actor_name: z.string().nullable(),
      approved_at: z.iso.datetime(),
    })
  ),
  nextCursor: z.string().nullable(),
});
export type AccountApprovalsQueryInput = {
  type: 'account.approvals';
  accountId: string;
  operation: 'pending' | 'history';
  after?: string;
};
export type AccountApprovalsQueryOutput =
  | { operation: 'pending'; page: z.infer<typeof accountApprovalPage> }
  | { operation: 'history'; page: z.infer<typeof accountApprovalHistory> };

declare module '@colanode/client/queries' {
  interface QueryMap {
    'account.approvals': {
      input: AccountApprovalsQueryInput;
      output: AccountApprovalsQueryOutput;
    };
  }
}
