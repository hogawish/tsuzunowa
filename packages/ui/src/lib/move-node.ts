import type {
  LocalDatabaseNode,
  LocalFolderNode,
  LocalPageNode,
} from '@colanode/client/types';
import type {
  SpaceMoveInput,
  SpaceMovePreview,
  SpaceMoveShares,
} from '@colanode/core';

export type NodeMovePreview = Extract<SpaceMovePreview, { status: 'ready' }>;

const reasons: Record<string, string> = {
  'inconsistent-ancestry':
    'The page hierarchy needs to be repaired before moving this item.',
  'unsupported-parent': 'Choose a Space, page or folder.',
  archived: 'Restore what is archived before moving it.',
  'same-parent': 'This item is already there.',
  cycle: 'An item cannot be moved into itself or one of its children.',
  'parent-changed':
    'This item has been moved in the meantime. Look at where it is now and try again.',
  'position-changed': 'The items there have changed. Choose the place again.',
  'mixed-subtree-roots':
    'Some descendants belong to a different Space. This move is unavailable.',
};

export const cycleReason = reasons.cycle!;

/** What a move would change. Throws the reason when it is not possible. */
export const previewMove = async (
  userId: string,
  candidate: SpaceMoveInput
): Promise<NodeMovePreview> => {
  const response = await window.colanode.executeMutation({
    type: 'node.move',
    action: 'preview',
    userId,
    candidate,
  });
  if (!response.success) throw new Error(response.error.message);
  if (response.output.action !== 'preview')
    throw new Error('Could not preview move.');
  const { result } = response.output;
  if (result.status === 'blocked')
    throw new Error(
      reasons[result.reason] ?? 'This destination is unavailable.'
    );
  return result;
};

export const applyMove = async (
  userId: string,
  candidate: SpaceMoveInput,
  approval: string,
  shares: SpaceMoveShares
): Promise<void> => {
  const response = await window.colanode.executeMutation({
    type: 'node.move',
    action: 'apply',
    userId,
    candidate,
    shares,
    approval,
  });
  if (!response.success) throw new Error(response.error.message);
};

/** Whether someone has to look at who can see it before it is moved. */
export const needsAccessReview = ({
  isSameSpace,
  invitedAbove,
  audience: { keep },
}: NodeMovePreview) =>
  !isSameSpace ||
  invitedAbove > 0 ||
  [keep.gains, keep.loses, keep.changes, keep.moreInside, keep.lessInside].some(
    (people) => people && people.length > 0
  );

/** Set when there is nothing to choose about the shares. */
export const initialShares = (
  preview: NodeMovePreview
): SpaceMoveShares | undefined => {
  const { people, groups, invitations } = preview.shares;
  return people + groups + invitations === 0 || !needsAccessReview(preview)
    ? 'keep'
    : undefined;
};

export type NodeMoveRequest = {
  node: LocalPageNode | LocalDatabaseNode | LocalFolderNode;
  parentId: string;
  /** See SpaceMoveInput. */
  after?: string | null;
  /** Whether a reference to the page would do as well, in another Space. */
  offersReference?: boolean;
};

export type NodeMoveOutcome = 'moved' | 'referenced' | 'cancelled';

type Reviewer = (request: NodeMoveRequest) => Promise<NodeMoveOutcome>;
let reviewer: Reviewer | null = null;

/** Called by the one dialog that asks before something is moved. */
export const provideMoveReview = (review: Reviewer) => {
  reviewer = review;
  return () => {
    if (reviewer === review) reviewer = null;
  };
};

/** Asks, and moves it when the answer is yes. */
export const reviewMove: Reviewer = async (request) => {
  if (!reviewer) throw new Error('Use “Move to…” to move this item.');
  return reviewer(request);
};

/** Moves what was cut to the page it is pasted in, and asks when needed. */
export const moveNode = async (
  userId: string,
  node: NodeMoveRequest['node'],
  parentId: string
): Promise<void> => {
  if (!node.parentId) return;
  const candidate = {
    nodeId: node.id,
    originalParentId: node.parentId,
    parentId,
  };
  const preview = await previewMove(userId, candidate);
  if (!needsAccessReview(preview))
    return applyMove(userId, candidate, preview.approval, 'keep');
  if ((await reviewMove({ node, parentId })) !== 'moved')
    throw new Error('You chose not to move it.');
};
