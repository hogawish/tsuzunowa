import type { NodeArchivePreview, NodeArchiveResult } from '@colanode/core';

export type NodeArchiveMutationInput = {
  type: 'node.archive';
  userId: string;
  nodeId: string;
} & (
  | { action: 'preview' }
  | { action: 'apply'; archived: boolean }
  /** Reads what something archived holds, while it is on screen. */
  | { action: 'open' }
);

export type NodeArchiveMutationOutput =
  | { action: 'preview'; result: NodeArchivePreview }
  | { action: 'apply'; result: NodeArchiveResult }
  /** `failed` may be asked again. `skipped`: it is not archived. */
  | { action: 'open'; status: 'ready' | 'missing' | 'skipped' | 'failed' };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.archive': {
      input: NodeArchiveMutationInput;
      output: NodeArchiveMutationOutput;
    };
  }
}
