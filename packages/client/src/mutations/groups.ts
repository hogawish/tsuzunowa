import type { GroupAction } from '@colanode/core';

export type GroupManageMutationInput = {
  type: 'group.manage';
  userId: string;
} & GroupAction;
export type GroupManageMutationOutput = { groupId: string };
declare module '@colanode/client/mutations' {
  interface MutationMap {
    'group.manage': {
      input: GroupManageMutationInput;
      output: GroupManageMutationOutput;
    };
  }
}
