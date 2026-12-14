import type { SpaceCreationPolicyOutput } from '@colanode/core';

export type SpaceCreationPolicyMutationInput = {
  type: 'workspace.space-creation-policy.set';
  userId: string;
  adminsOnly: boolean;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.space-creation-policy.set': {
      input: SpaceCreationPolicyMutationInput;
      output: SpaceCreationPolicyOutput;
    };
  }
}
