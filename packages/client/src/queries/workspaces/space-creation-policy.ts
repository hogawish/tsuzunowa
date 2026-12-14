import type { SpaceCreationPolicyOutput } from '@colanode/core';

export type SpaceCreationPolicyQueryInput = {
  type: 'workspace.space-creation-policy';
  userId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.space-creation-policy': {
      input: SpaceCreationPolicyQueryInput;
      output: SpaceCreationPolicyOutput | null;
    };
  }
}
