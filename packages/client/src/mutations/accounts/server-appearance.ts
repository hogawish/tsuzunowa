import type { ServerAppearance } from '@colanode/core';

export type ServerAppearanceMutationInput = {
  type: 'server.appearance.change';
  accountId: string;
  theme: ServerAppearance['theme'];
  expectedVersion: number;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'server.appearance.change': {
      input: ServerAppearanceMutationInput;
      output: ServerAppearance;
    };
  }
}
