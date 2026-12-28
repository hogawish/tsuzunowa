import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';

import { EditorNodeTypes } from '@colanode/core';

interface Point {
  x: number;
  y: number;
}

export interface HandleTarget {
  node: ProseMirrorNode;
  pos: number;
  depth: number;
}

// For these containers the first text line stands for the container itself.
export const FIRST_LINE_HOLDERS: string[] = [
  EditorNodeTypes.ListItem,
  EditorNodeTypes.TaskItem,
  EditorNodeTypes.Toggle,
];
// These have no handle of their own; the blocks inside them do.
const LAYOUT_ONLY: string[] = [
  EditorNodeTypes.ColumnList,
  EditorNodeTypes.Column,
  EditorNodeTypes.BulletList,
  EditorNodeTypes.OrderedList,
  EditorNodeTypes.TaskList,
];

/** A box around blocks, stored as a quote. Its blocks have their own handles. */
export const isContainer = (node: ProseMirrorNode) =>
  node.type.name === EditorNodeTypes.Blockquote &&
  node.attrs.container === true;

/** Keep the hovered block while crossing the gap to its floating controls. */
export const isInBlockHandleCorridor = (
  point: Point,
  block: Pick<DOMRect, 'left' | 'top' | 'height'>,
  controls?: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>
) => {
  if (
    controls &&
    point.x >= controls.left &&
    point.x <= controls.right &&
    point.y >= controls.top &&
    point.y <= controls.bottom
  )
    return true;
  const left = controls?.left ?? block.left - 80;
  const right = Math.max(block.left + 2, controls?.right ?? block.left);
  // Not past the block itself: beside the next block, that one takes over.
  return (
    point.x >= left - 2 &&
    point.x <= right &&
    point.y >= block.top &&
    point.y < block.top + Math.min(block.height, 32)
  );
};

const boxOf = (view: EditorView, pos: number) => {
  const dom = view.nodeDOM(pos);
  if (!(dom instanceof HTMLElement) || dom.hidden) return null;
  const { left, right, top, bottom, width, height } =
    dom.getBoundingClientRect();
  // Not drawn, like the inside of a closed toggle.
  if (!width && !height && !top && !left) return null;
  // The preview of a pasted address is drawn above the block it belongs to.
  const before = dom.previousElementSibling;
  const preview =
    before instanceof HTMLElement &&
    before.dataset.externalReferenceWidget !== undefined
      ? before.getBoundingClientRect().top
      : top;
  return { left, right, top: Math.min(top, preview), bottom };
};

/** The child of `parent` at the height of the point, or the closest one. */
const childBeside = (
  view: EditorView,
  parent: ProseMirrorNode,
  start: number,
  point: Point
) => {
  const positions: number[] = [];
  parent.forEach((_, offset) => positions.push(start + offset));
  const box = (index: number) =>
    index < positions.length ? boxOf(view, positions[index]!) : null;
  const child = (index: number) => ({
    node: parent.child(index),
    pos: positions[index]!,
  });
  const first = box(0);
  if (!first) return null;

  if (parent.type.name === EditorNodeTypes.ColumnList) {
    const second = box(1);
    if (second && second.top < first.bottom) {
      // Side by side. The gap between two columns is the margin of the right
      // one, where the handles of its blocks are.
      const index = positions.findIndex(
        (_, column) => point.x <= (box(column)?.right ?? -Infinity)
      );
      return child(index === -1 ? positions.length - 1 : index);
    }
  }

  // Blocks follow each other downwards, so a long page needs few lookups.
  let low = 0;
  let high = positions.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = box(middle);
    if (candidate && candidate.top <= point.y) low = middle;
    else high = middle - 1;
  }
  // A block that is not shown to this reader takes no height.
  let current = box(low)!;
  while (low > 0 && current.bottom === current.top) current = box(--low)!;
  const next = box(low + 1);
  return child(
    next &&
      point.y > current.bottom &&
      next.top - point.y < point.y - current.bottom
      ? low + 1
      : low
  );
};

/**
 * The height of the strip along the top of a container, above its first block.
 * It stands for the container itself; everything below belongs to the blocks.
 */
export const containerEdge = (view: EditorView, pos: number) => {
  const box = boxOf(view, pos);
  const first = boxOf(view, pos + 1);
  return box && first ? Math.max(0, first.top - box.top) : 0;
};

/**
 * The container whose left border the handle of the block at `pos` stays
 * outside of: the outermost one around it, or the block itself. The padding is
 * too narrow for the handle, which would cover the border or the text. A
 * column with another one on its left has room of its own.
 */
export const handleFrame = (view: EditorView, pos: number) => {
  const { doc } = view.state;
  const $pos = doc.resolve(pos);
  let frame: number | null = null;
  for (let depth = 1; depth <= $pos.depth; depth++) {
    const node = $pos.node(depth);
    const before = $pos.before(depth);
    if (isContainer(node)) frame ??= before;
    else if (node.type.name === EditorNodeTypes.Column) {
      // On a narrow page the columns are below each other instead.
      const first = boxOf(view, $pos.start(depth - 1));
      const own = boxOf(view, before);
      if (first && own && own.left > first.left) frame = null;
    }
  }
  const node = doc.nodeAt(pos);
  if (node && isContainer(node)) frame ??= pos;
  return frame === null ? null : boxOf(view, frame);
};

/**
 * The block next to a point in the margin or between two blocks: the innermost
 * one at that height that has a handle. Null while nothing is laid out.
 */
export const findBlockBeside = (
  view: EditorView,
  point: Point
): HandleTarget | null => {
  let parent = view.state.doc;
  let start = 0;
  for (let depth = 1; ; depth++) {
    const found = childBeside(view, parent, start, point);
    if (!found) return null;
    const { node, pos } = found;

    if (FIRST_LINE_HOLDERS.includes(node.type.name)) {
      const line = childBeside(view, node, pos + 1, point);
      if (!line || line.pos === pos + 1) return { node, pos, depth };
    } else if (isContainer(node)) {
      const first = boxOf(view, pos + 1);
      if (!first || point.y < first.top) return { node, pos, depth };
    } else if (!LAYOUT_ONLY.includes(node.type.name)) {
      return { node, pos, depth };
    }
    parent = node;
    start = pos + 1;
  }
};
