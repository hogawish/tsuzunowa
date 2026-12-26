import type { SpaceCreationOutput } from '@colanode/core';

export type SpaceCreationQueryInput = {
  type: 'workspace.space-creation';
  userId: string;
};

declare module '@colanode/client/queries' {
  interface QueryMap {
    'workspace.space-creation': {
      input: SpaceCreationQueryInput;
      output: SpaceCreationOutput | null;
    };
  }
}
