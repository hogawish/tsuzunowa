import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { Fragment, Slice } from '@tiptap/pm/model';
import {
  type EditorState,
  NodeSelection,
  type Transaction,
} from '@tiptap/pm/state';

import { EditorNodeTypes, getBlockIndent } from '@colanode/core';

/**
 * A block nested under a paragraph stays a sibling of it in the document and
 * carries how many levels deep it sits. Its children are the blocks after it
 * that sit deeper. A client that does not know the attribute therefore still
 * shows every block, in order, with the same IDs.
 */
export const INDENTABLE_BLOCKS: string[] = [
  EditorNodeTypes.Paragraph,
  EditorNodeTypes.Heading1,
  EditorNodeTypes.Heading2,
  EditorNodeTypes.Heading3,
  EditorNodeTypes.Blockquote,
  EditorNodeTypes.BulletList,
  EditorNodeTypes.OrderedList,
  EditorNodeTypes.TaskList,
  EditorNodeTypes.Toggle,
  EditorNodeTypes.ColumnList,
  EditorNodeTypes.CodeBlock,
  EditorNodeTypes.HorizontalRule,
  EditorNodeTypes.Table,
  EditorNodeTypes.Page,
  'database',
  EditorNodeTypes.File,
  EditorNodeTypes.TempFile,
  EditorNodeTypes.Folder,
];

// The first child is the block's own line, not something inside it.
const OWN_LINE_HOLDERS: string[] = [
  EditorNodeTypes.Toggle,
  EditorNodeTypes.ListItem,
  EditorNodeTypes.TaskItem,
];

/** Containers in which Tab nests a block under the paragraph above it. */
const NESTING_CONTAINERS: string[] = [
  'doc',
  EditorNodeTypes.Toggle,
  EditorNodeTypes.Column,
];

export interface BlockRun {
  /** Depth of the container the blocks share. */
  depth: number;
  startIndex: number;
  /** Exclusive. */
  endIndex: number;
}

export const nodeIndent = (node: ProseMirrorNode | null | undefined) =>
  getBlockIndent(node?.attrs);

export const canIndent = (node: ProseMirrorNode) =>
  INDENTABLE_BLOCKS.includes(node.type.name) &&
  node.type.spec.attrs?.indent !== undefined;

export const isNestingContainer = (node: ProseMirrorNode) =>
  NESTING_CONTAINERS.includes(node.type.name) ||
  (node.type.name === EditorNodeTypes.Blockquote &&
    node.attrs.container === true);

export const blockIndentStyle = (indent: number) =>
  `min(${indent * 1.5}rem, 60%)`;

/** The end (exclusive) of the blocks nested under `startIndex..endIndex`. */
export const nestedEndIndex = (
  container: ProseMirrorNode,
  startIndex: number,
  endIndex = startIndex + 1
) => {
  let level = Infinity;
  for (let index = startIndex; index < endIndex; index++)
    level = Math.min(level, nodeIndent(container.child(index)));
  let end = endIndex;
  while (end < container.childCount && nodeIndent(container.child(end)) > level)
    end++;
  return end;
};

/** Where the block at `pos` ends once everything nested under it is counted. */
export const nestedBlockEnd = (doc: ProseMirrorNode, pos: number) => {
  const $pos = doc.resolve(pos);
  return $pos.posAtIndex(nestedEndIndex($pos.parent, $pos.index()));
};

/** The selected block together with the blocks nested under it. */
export const selectedBlockSlice = (state: EditorState) => {
  const { selection, doc } = state;
  if (!(selection instanceof NodeSelection)) return selection.content();
  const end = nestedBlockEnd(doc, selection.from);
  return end === selection.to
    ? selection.content()
    : doc.slice(selection.from, end);
};

/** Move every top-level block so that the first one sits at `level`. */
export const rebaseIndent = (content: Fragment, level: number) => {
  const first = content.firstChild;
  if (!first) return content;
  const shift = level - nodeIndent(first);
  if (!shift) return content;
  const blocks: ProseMirrorNode[] = [];
  content.forEach((node) => {
    blocks.push(
      canIndent(node)
        ? node.type.create(
            { ...node.attrs, indent: Math.max(0, nodeIndent(node) + shift) },
            node.content,
            node.marks
          )
        : node
    );
  });
  return Fragment.from(blocks);
};

export const rebaseSliceIndent = (slice: Slice, level: number) => {
  const content = rebaseIndent(slice.content, level);
  return content === slice.content
    ? slice
    : new Slice(content, slice.openStart, slice.openEnd);
};

export const hasIndent = (doc: ProseMirrorNode) => {
  let found = false;
  doc.descendants((node) => {
    if (nodeIndent(node) > 0) found = true;
    return !found && !node.isTextblock;
  });
  return found;
};

/**
 * The selected block and its level, when the caret is in a text block or a
 * whole block is selected.
 */
const selectedBlock = (state: EditorState) => {
  const { selection } = state;
  if (selection instanceof NodeSelection)
    return { node: selection.node, pos: selection.from };
  const { $from } = selection;
  return $from.depth > 0 && $from.parent.isTextblock
    ? { node: $from.parent, pos: $from.before() }
    : null;
};

/** Blocks pasted next to a nested block join it at its level. */
export const selectionIndent = (state: EditorState) =>
  nodeIndent(selectedBlock(state)?.node);

const blockId = (node: ProseMirrorNode): string | null =>
  typeof node.attrs.id === 'string' ? node.attrs.id : null;

interface Placement {
  /** Levels of the block and of everything around it, added up. */
  total: number;
  parentId: string | null;
}

const readPlacements = (doc: ProseMirrorNode) => {
  const placements = new Map<string, Placement>();
  const walk = (parent: ProseMirrorNode, around: number) =>
    parent.forEach((node) => {
      if (!node.isBlock) return;
      const total = around + nodeIndent(node);
      const id = blockId(node);
      if (id) placements.set(id, { total, parentId: blockId(parent) });
      if (!node.isTextblock) walk(node, total);
    });
  walk(doc, 0);
  return placements;
};

/**
 * Levels for the children of one container, without gaps: a block sits exactly
 * one level below the nearest block above it that is less deep.
 */
export const settleLevels = (levels: number[]) => {
  const parents: { level: number; settled: number }[] = [];
  return levels.map((level) => {
    while (parents.length && parents.at(-1)!.level >= level) parents.pop();
    const settled = parents.length ? parents.at(-1)!.settled + 1 : 0;
    parents.push({ level, settled });
    return settled;
  });
};

/**
 * Bring the levels back in line after an edit: a list or toggle made from a
 * nested block takes over its level, a block moved into or out of a container
 * keeps its place on screen, new blocks join the level they were added at, and
 * no block is left deeper than something above it allows.
 */
export const settleIndents = (
  tr: Transaction,
  before: EditorState,
  options: {
    /** The edit placed its blocks itself; only close gaps. */
    placed: boolean;
    /** Where the caret's block ended up, when the user added blocks there. */
    addedAt: number | null;
  }
) => {
  const old = options.placed ? null : readPlacements(before.doc);
  const anchor = selectedBlock(before);
  const anchorId = anchor && blockId(anchor.node);
  const anchorLevel = nodeIndent(anchor?.node);

  const firstKnown = (node: ProseMirrorNode): string | null => {
    const id = blockId(node);
    if (id && old!.has(id)) return id;
    if (node.isTextblock) return null;
    for (const child of node.children) {
      const known = firstKnown(child);
      if (known) return known;
    }
    return null;
  };

  const settle = (
    container: ProseMirrorNode,
    start: number,
    around: number
  ) => {
    const children = container.children;
    if (!children.some((child) => child.isBlock)) return;
    const levels = children.map(nodeIndent);

    if (old) {
      const known = children.map(firstKnown);
      children.forEach((child, index) => {
        const id = blockId(child);
        const from = known[index] ? old.get(known[index]!)! : null;
        if (!from) return;
        const isWrapper = known[index] !== id;
        if (
          isWrapper ? levels[index] === 0 : from.parentId !== blockId(container)
        )
          levels[index] = Math.max(0, from.total - around);
      });

      let offset = start;
      for (let index = 0; index < children.length; ) {
        const runStart = index;
        const from = offset;
        while (index < children.length && !known[index])
          offset += children[index++]!.nodeSize;
        if (index === runStart) {
          offset += children[index++]!.nodeSize;
          continue;
        }
        const previous = children[runStart - 1];
        const replaced =
          options.addedAt !== null &&
          options.addedAt >= from &&
          options.addedAt <= offset &&
          !children.some((child) => blockId(child) === anchorId);
        const follows =
          options.addedAt !== null &&
          !!previous &&
          !!anchorId &&
          blockId(previous) === anchorId;
        const next = index < children.length ? levels[index]! : 0;
        let level = levels[runStart]!;
        if (replaced || follows) level = Math.max(level, anchorLevel);
        // Something added above a nested block belongs beside that block.
        if (!replaced) level = Math.max(level, next);
        const shift = level - levels[runStart]!;
        for (let added = runStart; added < index; added++)
          levels[added]! += shift;
      }
    }

    const ownLine = OWN_LINE_HOLDERS.includes(container.type.name) ? 1 : 0;
    const settled = [
      ...levels.slice(0, ownLine).map(() => 0),
      ...settleLevels(levels.slice(ownLine)),
    ];
    let pos = start;
    children.forEach((child, index) => {
      const level = canIndent(child) ? settled[index]! : 0;
      if (canIndent(child) && nodeIndent(child) !== level)
        tr.setNodeAttribute(pos, 'indent', level);
      if (!child.isTextblock && !child.isLeaf)
        settle(child, pos + 1, around + level);
      pos += child.nodeSize;
    });
  };
  settle(tr.doc, 0, 0);
};

/** Change the level of a run of blocks by one; positions do not move. */
export const shiftRun = (
  tr: Transaction,
  $pos: ResolvedPos,
  run: BlockRun,
  by: 1 | -1
) => {
  const container = $pos.node(run.depth);
  let pos = $pos.posAtIndex(run.startIndex, run.depth);
  for (let index = run.startIndex; index < run.endIndex; index++) {
    const child = container.child(index);
    if (canIndent(child))
      tr.setNodeAttribute(pos, 'indent', Math.max(0, nodeIndent(child) + by));
    pos += child.nodeSize;
  }
  return tr;
};
