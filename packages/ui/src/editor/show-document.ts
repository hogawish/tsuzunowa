import type { Editor } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import {
  NodeSelection,
  type Selection,
  type Transaction,
} from '@tiptap/pm/state';

/** The blocks that the selection begins or ends in, and all around them. */
const blocksOfSelection = (selection: Selection): Set<string> => {
  const ids = new Set<string>();
  const add = (node: Node) => {
    if (typeof node.attrs.id === 'string') ids.add(node.attrs.id);
  };
  for (const $end of [selection.$from, selection.$to])
    for (let depth = 1; depth <= $end.depth; depth++) add($end.node(depth));
  if (selection instanceof NodeSelection) add(selection.node);
  return ids;
};

/** Changes the text of a line where it differs. The line begins at `start`. */
const changeText = (tr: Transaction, now: Node, next: Node, start: number) => {
  const from = now.content.findDiffStart(next.content);
  const to = now.content.findDiffEnd(next.content);
  if (from === null || !to) return;
  // In "aa" to "aaa" the same letter counts for both ends.
  const overlap = Math.max(0, from - Math.min(to.a, to.b));
  tr.replace(
    start + from,
    start + to.a + overlap,
    next.slice(from, to.b + overlap)
  );
};

/**
 * Changes what is in `now`, which begins at `start`, to what is in `next`. The
 * blocks of `keep` stay the same blocks. Goes from the end to the start, so
 * that the places still to come do not move.
 */
const changeBlocks = (
  tr: Transaction,
  now: Node,
  next: Node,
  start: number,
  keep: Set<string>
) => {
  const places: number[] = [];
  now.forEach((_, offset) => places.push(start + offset));
  places.push(start + now.content.size);

  const kept: [number, number][] = [];
  let after = 0;
  now.forEach((child, _, index) => {
    if (!keep.has(child.attrs.id)) return;
    for (let other = after; other < next.childCount; other++) {
      const { type, attrs } = next.child(other);
      if (type !== child.type || attrs.id !== child.attrs.id) continue;
      kept.push([index, other]);
      after = other + 1;
      return;
    }
  });

  let end = now.childCount;
  let nextEnd = next.childCount;
  for (const [index, other] of [...kept.reverse(), [-1, -1] as const]) {
    let from = index + 1;
    let nextFrom = other + 1;
    while (
      from < end &&
      nextFrom < nextEnd &&
      now.child(from).eq(next.child(nextFrom))
    ) {
      from++;
      nextFrom++;
    }
    while (
      from < end &&
      nextFrom < nextEnd &&
      now.child(end - 1).eq(next.child(nextEnd - 1))
    ) {
      end--;
      nextEnd--;
    }
    if (from < end || nextFrom < nextEnd)
      tr.replaceWith(
        places[from]!,
        places[end]!,
        next.children.slice(nextFrom, nextEnd)
      );
    end = index;
    nextEnd = other;
    if (index < 0) break;

    const child = now.child(index);
    const nextChild = next.child(other);
    if (child.eq(nextChild)) continue;
    const place = places[index]!;
    if (child.isTextblock) changeText(tr, child, nextChild, place + 1);
    else changeBlocks(tr, child, nextChild, place + 1, keep);
    if (!child.sameMarkup(nextChild))
      tr.setNodeMarkup(place, null, nextChild.attrs, nextChild.marks);
  }
};

/**
 * Shows another version of the document, and changes only what differs. With
 * everything replaced, the caret would leave its line for a moment. That closes
 * the menus that belong to it, and they open anew, from their beginning.
 */
export const showDocument = (editor: Editor, next: Node) => {
  const { state, view } = editor;
  let { tr } = state;
  try {
    changeBlocks(tr, state.doc, next, 0, blocksOfSelection(state.selection));
  } catch {
    // Halfway, a block can lack something that it must have.
  }
  if (!tr.doc.content.eq(next.content))
    tr = state.tr.replaceWith(0, state.doc.content.size, next.content);
  // This is what is stored, and not an edit.
  view.dispatch(tr.setMeta('preventUpdate', true));
};
