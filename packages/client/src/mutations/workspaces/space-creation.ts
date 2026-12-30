import type { SpaceCreationMode, SpaceCreationOutput } from '@colanode/core';

export type SpaceCreationMutationInput = {
  type: 'workspace.space-creation.set';
  userId: string;
  change: { mode: SpaceCreationMode } | { personId: string; allowed: boolean };
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'workspace.space-creation.set': {
      input: SpaceCreationMutationInput;
      output: SpaceCreationOutput;
    };
  }
}
