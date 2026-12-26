import { WorkspaceRole } from '@colanode/core';

export type UserRoleUpdateMutationInput = {
  type: 'user.role.update';
  /** The person making the change, whose workspace it is made in. */
  userId: string;
  /** The person whose role changes. */
  targetUserId: string;
  role: WorkspaceRole;
  /** Give a removed member the spaces, pages and groups they had before. */
  restoreAccess?: boolean;
};

export type UserRoleUpdateMutationOutput = {
  success: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'user.role.update': {
      input: UserRoleUpdateMutationInput;
      output: UserRoleUpdateMutationOutput;
    };
  }
}
