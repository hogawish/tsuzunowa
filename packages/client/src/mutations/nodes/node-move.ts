import type { BrowseList } from '@colanode/client/queries/workspaces/workspace-browse';
import type {
  NotionRepairFollowupInput,
  NotionRepairFollowupResult,
  SpaceMoveInput,
  SpaceMovePreview,
  SpaceMoveResult,
  SpaceMoveShares,
} from '@colanode/core';

export type NodeMoveCandidate = Extract<
  NotionRepairFollowupInput,
  { kind: 'parent' }
>;

export type NodeMoveMutationInput = {
  type: 'node.move';
  userId: string;
} & (
  | { action: 'list'; nodeId: string; parentId: string; cursor?: string }
  | { action: 'preview'; candidate: NodeMoveCandidate }
  | { action: 'apply'; candidate: NodeMoveCandidate; approval: string }
  | { action: 'preview-space'; candidate: SpaceMoveInput }
  | {
      action: 'apply-space';
      candidate: SpaceMoveInput;
      shares: SpaceMoveShares;
      approval: string;
    }
);

export type NodeMoveMutationOutput =
  | { action: 'list'; list: BrowseList }
  | { action: 'preview' | 'apply'; result: NotionRepairFollowupResult }
  | { action: 'preview-space'; result: SpaceMovePreview }
  | { action: 'apply-space'; result: SpaceMoveResult };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.move': {
      input: NodeMoveMutationInput;
      output: NodeMoveMutationOutput;
    };
  }
}
