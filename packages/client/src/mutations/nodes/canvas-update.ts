import type { CanvasOperation } from '@colanode/core';

export type CanvasUpdateMutationInput = {
  type: 'canvas.update';
  userId: string;
  databaseId: string;
  viewId: string;
  operation: CanvasOperation;
};

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'canvas.update': {
      input: CanvasUpdateMutationInput;
      output: { success: boolean };
    };
  }
}
