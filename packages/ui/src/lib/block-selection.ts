// Added in the Tsuzunowa fork.
import type { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type {
  Node as ProseMirrorNode,
  ResolvedPos,
  Slice,
} from '@tiptap/pm/model';
import {
  type EditorState,
  NodeSelection,
  Selection,
  SelectionRange,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import type { Mappable } from '@tiptap/pm/transform';
import { toast } from 'sonner';

import { EditorNodeTypes } from '@colanode/core';
import { nestedBlockEnd } from '@colanode/ui/lib/block-indent';

/** Set on the edit that takes blocks away, so that it is undone on its own. */
export const BLOCKS_REMOVED = 'blocksRemoved';

/** Set on the line added for a paste, which arrives in the same event. */
export const PASTE_FOLLOWS = 'pasteFollows';

const LISTS: string[] = [
  EditorNodeTypes.BulletList,
  EditorNodeTypes.OrderedList,
  EditorNodeTypes.TaskList,
];

// The first child is the block's own line. It cannot go without the block.
const OWN_LINE_HOLDERS: string[] = [
  EditorNodeTypes.Toggle,
  EditorNodeTypes.ListItem,
  EditorNodeTypes.TaskItem,
];

// Parts of a layout, which their own commands add and remove.
const LAYOUT_PARTS: string[] = [
  EditorNodeTypes.Column,
  EditorNodeTypes.TableRow,
  EditorNodeTypes.TableCell,
  EditorNodeTypes.TableHeader,
];

/** The last place to type in a block that is in view when it is folded. */
const lineEnd = (node: ProseMirrorNode, pos: number): number | null => {
  if (node.isTextblock) return pos + 1 + node.content.size;
  if (node.type.name === EditorNodeTypes.Toggle)
    return lineEnd(node.firstChild!, pos + 1);
  let end = pos + 1 + node.content.size;
  for (let index = node.childCount - 1; index >= 0; index--) {
    const child = node.child(index);
    end -= child.nodeSize;
    const found = child.isText ? null : lineEnd(child, end);
    if (found !== null) return found;
  }
  return null;
};

/** After a removal: the end of what is above, else the start of what follows. */
const caretNear = ($pos: ResolvedPos) => {
  const { nodeBefore, nodeAfter, pos, doc } = $pos;
  const above = nodeBefore && lineEnd(nodeBefore, pos - nodeBefore.nodeSize);
  if (above !== null) return TextSelection.create(doc, above);
  const below = Selection.findFrom($pos, 1, true);
  if (below && nodeAfter && below.from < pos + nodeAfter.nodeSize) return below;
  return Selection.findFrom($pos, -1, true) ?? below ?? Selection.near($pos);
};

const removeBlocks = (tr: Transaction, from: number, to: number) => {
  const $from = tr.doc.resolve(from);
  let depth = $from.depth;
  let start = $from.index();
  let end = tr.doc.resolve(to).index(depth);
  // A list goes with its last item.
  while (
    LISTS.includes($from.node(depth).type.name) &&
    end - start === $from.node(depth).childCount
  ) {
    from = $from.before(depth);
    to = $from.after(depth);
    depth--;
    start = $from.index(depth);
    end = start + 1;
  }

  const parent = $from.node(depth);
  const isOwnLine = start === 0 && OWN_LINE_HOLDERS.includes(parent.type.name);
  if (!isOwnLine && parent.canReplace(start, end)) {
    tr.delete(from, to);
    tr.setSelection(caretNear(tr.doc.resolve(from)));
  } else {
    // A column, a quote, a table cell or the page keeps a line to type in.
    const line = tr.doc.type.schema.nodes.paragraph?.createAndFill();
    if (!line || !parent.canReplaceWith(start, end, line.type)) return;
    tr.replaceWith(from, to, line);
    tr.setSelection(TextSelection.create(tr.doc, from + 1));
  }
  closeHistory(tr).setMeta(BLOCKS_REMOVED, true);
};

/**
 * A selected block together with the blocks nested under it. Those are its
 * siblings in the document, so a plain node selection would leave them out of
 * what is copied, cut and deleted.
 */
export class BlockSelection extends NodeSelection {
  constructor($pos: ResolvedPos) {
    super($pos);
    const $end = $pos.doc.resolve(nestedBlockEnd($pos.doc, $pos.pos));
    Object.assign(this, {
      $head: $end,
      ranges: [new SelectionRange($pos, $end)],
    });
  }

  override map(doc: ProseMirrorNode, mapping: Mappable): Selection {
    const mapped = super.map(doc, mapping);
    return mapped instanceof NodeSelection
      ? new BlockSelection(mapped.$from)
      : mapped;
  }

  override content(): Slice {
    return this.$from.doc.slice(this.from, this.to);
  }

  override replace(tr: Transaction, content?: Slice) {
    if (content?.size) super.replace(tr, content);
    else removeBlocks(tr, this.from, this.to);
  }
}

export const selectedWholeBlock = (state: EditorState) => {
  const { selection } = state;
  return selection instanceof NodeSelection &&
    selection.node.isBlock &&
    !LAYOUT_PARTS.includes(selection.node.type.name)
    ? selection
    : null;
};

/** Every block that goes when the block at `pos` goes, itself included. */
export const blocksTakenWith = (doc: ProseMirrorNode, pos: number) => {
  const blocks: { node: ProseMirrorNode; pos: number }[] = [];
  doc.nodesBetween(pos, nestedBlockEnd(doc, pos), (node, at) => {
    if (at < pos) return true;
    if (node.isBlock) blocks.push({ node, pos: at });
    return !node.isTextblock;
  });
  return blocks;
};

const REFERENCES = ['page', 'folder', 'database', 'file', 'tempFile'];

/** Blocks that show something with content of its own, stored elsewhere. */
export const isReference = (node: ProseMirrorNode) =>
  REFERENCES.includes(node.type.name) && !node.attrs.sourceDatabaseId;

/** The IDs of the embedded items in a document. */
export const referenceIds = (doc: ProseMirrorNode) => {
  const ids = new Set<string>();
  doc.descendants((node) => {
    if (isReference(node)) ids.add(node.attrs.id);
    return !node.isTextblock;
  });
  return ids;
};

export const selectsReference = ({ doc, selection }: EditorState) => {
  let found = false;
  for (const { $from, $to } of selection.ranges)
    doc.nodesBetween($from.pos, $to.pos, (node) => {
      if (isReference(node)) found = true;
      return !found;
    });
  return found;
};

/**
 * Whether moving this range takes an embedded item out of its place. An item
 * in a toggle, say, stays in its place when the whole toggle moves.
 */
export const displacesReference = (
  doc: ProseMirrorNode,
  from: number,
  to: number
) => {
  let found = false;
  doc.nodesBetween(from, to, (node, pos) => {
    const $pos = doc.resolve(pos);
    if (
      isReference(node) &&
      ($pos.depth === 0 || $pos.before() < from || $pos.after() > to)
    )
      found = true;
    return !found;
  });
  return found;
};

export const REFERENCES_KEPT =
  'Embedded items cannot be moved or removed on a shared page.';

export const showReferencesKept = () =>
  toast.error(REFERENCES_KEPT, { id: 'references-kept' });

export const showNothingPasted = () =>
  toast.info('This cannot be pasted here.', { id: 'nothing-pasted' });

/** Whether this editor refuses to save without the embedded items. */
export const keepsReferences = (editor: Editor) =>
  (
    editor.storage as unknown as Record<
      string,
      { keepsReferences?: boolean } | undefined
    >
  ).blockSelection?.keepsReferences === true;

/** Remove the block at `pos` with everything inside and nested under it. */
export const deleteBlock = (
  state: EditorState,
  pos: number
): Transaction | null => {
  const node = state.doc.nodeAt(pos);
  if (!node?.isBlock || LAYOUT_PARTS.includes(node.type.name)) return null;
  const tr = state.tr;
  tr.setSelection(new BlockSelection(state.doc.resolve(pos))).deleteSelection();
  return tr.docChanged ? tr.scrollIntoView() : null;
};
