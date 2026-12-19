import type { BrowseList } from '@colanode/client/queries/workspaces/workspace-browse';
import type {
  NotionRepairFollowupInput,
  NotionRepairFollowupResult,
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
);

export type NodeMoveMutationOutput =
  | { action: 'list'; list: BrowseList }
  | { action: 'preview' | 'apply'; result: NotionRepairFollowupResult };

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'node.move': {
      input: NodeMoveMutationInput;
      output: NodeMoveMutationOutput;
    };
  }
}
