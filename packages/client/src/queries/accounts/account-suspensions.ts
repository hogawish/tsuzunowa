import { z } from 'zod/v4';

export const accountSuspensionPage = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      email: z.string(),
      avatar: z.string().nullable(),
      status: z.number().int(),
      suspendedAt: z.iso.datetime().nullable(),
      suspendedBy: z.string().nullable(),
      isSelf: z.boolean(),
      isOperator: z.boolean(),
      onlyOwnerOf: z.array(z.object({ id: z.string(), name: z.string() })),
      onlyAdminOfSpaces: z.number().int().nonnegative(),
    })
  ),
  suspendedCount: z.number().int().nonnegative(),
  nextCursor: z.string().nullable(),
});

export type AccountSuspensionPage = z.infer<typeof accountSuspensionPage>;

export type AccountSuspensionsQueryInput = {
  type: 'account.suspensions';
  accountId: string;
  search: string;
  suspended: boolean;
  after?: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'account.suspensions': {
      input: AccountSuspensionsQueryInput;
      output: AccountSuspensionPage;
    };
  }
}
