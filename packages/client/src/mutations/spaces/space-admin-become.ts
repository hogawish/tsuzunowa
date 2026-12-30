import type { BecomeSpaceAdminInput } from '@colanode/core';

export type SpaceAdminBecomeInput = BecomeSpaceAdminInput & {
  type: 'space.admin.become';
  accountId: string;
  workspaceId: string;
  spaceId: string;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'space.admin.become': {
      input: SpaceAdminBecomeInput;
      output: { success: true };
    };
  }
}
