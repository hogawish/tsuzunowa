// Added in the Tsuzunowa fork.
import { generateFractionalIndex } from '@colanode/core/lib/nodes';
import { compareString } from '@colanode/core/lib/utils';
import type { SpaceChildAttributes } from '@colanode/core/registry/nodes/space';

/**
 * The index that puts a child right after a sibling, first for null, or last.
 * Only children that were placed by hand have an index of their own. The
 * others follow the order in which they were made. Returns null when `after`
 * is not a sibling.
 */
export const getSpaceChildIndex = (
  settings: Record<string, SpaceChildAttributes>,
  childIds: readonly string[],
  childId: string,
  after: string | null
): string | null => {
  let last: string | null = null;
  const siblings = childIds
    .toSorted(compareString)
    .map((id) => {
      last = generateFractionalIndex(last, null);
      return { id, index: settings[id]?.index ?? last };
    })
    .filter(({ id }) => id !== childId)
    .sort((a, b) => compareString(a.index, b.index));
  const position =
    after === 'last'
      ? siblings.length - 1
      : siblings.findIndex(({ id }) => id === after);
  if (position < 0 && after !== null && after !== 'last') return null;

  const previous = siblings[position]?.index ?? null;
  // An item keeps its index when it comes from another parent, so two of them
  // can have the same one, and nothing fits in between.
  const next =
    siblings
      .slice(position + 1)
      .find(({ index }) => previous === null || index > previous)?.index ??
    null;
  const index = generateFractionalIndex(previous, next);
  // The next child to be made would be given the same one.
  const upcoming = generateFractionalIndex(last, null);
  return index === upcoming
    ? generateFractionalIndex(previous, upcoming)
    : index;
};
