import { z } from 'zod/v4';

export const userPreviousAccess = z.object({
  spaces: z.number().int(),
  spacesWithoutOtherAdmin: z.number().int(),
  pages: z.number().int(),
  groups: z.number().int(),
});

export type UserPreviousAccess = z.infer<typeof userPreviousAccess>;

export type UserPreviousAccessQueryInput = {
  type: 'user.previous-access';
  /** The person asking, whose workspace it is asked in. */
  userId: string;
  /** The removed person. */
  targetUserId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'user.previous-access': {
      input: UserPreviousAccessQueryInput;
      output: UserPreviousAccess;
    };
  }
}
