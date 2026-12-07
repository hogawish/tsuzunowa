import type {
  GroupAccessSource,
  GroupTarget,
  NodeRole,
  WorkspaceGroup,
} from '@colanode/core';

export type GroupListQueryInput = { type: 'group.list'; userId: string };
export type GroupTargetQueryInput = {
  type: 'group.target';
  userId: string;
  targetId: string;
};
export type GroupAccessQueryInput = { type: 'group.access'; userId: string };
export type GroupSourcesQueryInput = { type: 'group.sources'; userId: string };
export type GroupQueryInput =
  | GroupListQueryInput
  | GroupTargetQueryInput
  | GroupAccessQueryInput
  | GroupSourcesQueryInput;
declare module '@colanode/client/queries' {
  interface QueryMap {
    'group.list': { input: GroupListQueryInput; output: WorkspaceGroup[] };
    'group.target': { input: GroupTargetQueryInput; output: GroupTarget };
    'group.access': {
      input: GroupAccessQueryInput;
      output: Record<string, NodeRole>;
    };
    'group.sources': {
      input: GroupSourcesQueryInput;
      output: (GroupAccessSource & { targetId: string })[];
    };
  }
}
