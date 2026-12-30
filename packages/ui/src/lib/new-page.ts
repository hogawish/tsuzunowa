// Added in the Tsuzunowa fork.
import type { LocalPageNode } from '@colanode/client/types';

const JUST_MADE_MS = 60_000;

/** Whether this person made the page a moment ago, and so is about to write. */
export const isNewOwnPage = (
  page: Pick<LocalPageNode, 'createdAt' | 'createdBy'>,
  userId: string
) =>
  page.createdBy === userId &&
  Math.abs(Date.now() - Date.parse(page.createdAt)) < JUST_MADE_MS;
