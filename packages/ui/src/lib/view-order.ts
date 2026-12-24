import { compareString, generateFractionalIndex } from '@colanode/core';

type OrderedView = { id: string; index: string };

/**
 * Puts views in the order of their stored positions. Positions are compared
 * by character code, as they are generated: a language-aware order puts "Zz",
 * the position in front of "a0", behind it.
 */
export const sortViews = <T extends OrderedView>(views: readonly T[]): T[] =>
  [...views].sort((a, b) => compareString(a.index, b.index));

/**
 * The positions to store so that a view lands beside another one. Only the
 * moved view changes, unless the views around it share one position and leave
 * no room between them: those right after it are then spread out as well.
 */
export const moveView = (
  views: readonly OrderedView[],
  viewId: string,
  anchorId: string,
  side: 'before' | 'after'
): OrderedView[] => {
  const from = views.findIndex((view) => view.id === viewId);
  const moved = views[from];
  const order = views.filter((view) => view.id !== viewId);
  const anchor = order.findIndex((view) => view.id === anchorId);
  if (!moved || anchor === -1) return [];

  const to = side === 'before' ? anchor : anchor + 1;
  if (to === from) return [];

  let previous = order[to - 1]?.index ?? null;
  const following = order.slice(to);
  const room = following.findIndex(
    (view) => previous === null || compareString(view.index, previous) > 0
  );
  const next = following[room]?.index ?? null;
  const crowded = room === -1 ? following : following.slice(0, room);

  return [moved, ...crowded].map(({ id }) => {
    previous = generateFractionalIndex(previous, next);
    return { id, index: previous };
  });
};
