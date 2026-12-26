import type { BrowseList } from '@colanode/client/queries/workspaces/workspace-browse';
import type {
  SpaceMoveInput,
  SpaceMovePreview,
  SpaceMoveResult,
  SpaceMoveShares,
} from '@colanode/core';

export type NodeMoveMutationInput = {
  type: 'node.move';
  userId: string;
} & (
  | { action: 'list'; nodeId: string; parentId: string; cursor?: string }
  | { action: 'preview'; candidate: SpaceMoveInput }
  | {
      action: 'apply';
      candidate: SpaceMoveInput;
      shares: SpaceMoveShares;
      approval: string;
    }
);

export type NodeMoveMutationOutput =
  | { action: 'list'; list: BrowseList }
  | { action: 'preview'; result: SpaceMovePreview }
  | { action: 'apply'; result: SpaceMoveResult };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.move': {
      input: NodeMoveMutationInput;
      output: NodeMoveMutationOutput;
    };
  }
}
