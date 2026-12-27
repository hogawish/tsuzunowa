// Added in the Tsuzunowa fork.
import type { Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';

import { EditorNodeTypes } from '@colanode/core';
import { findFormattingBlock } from '@colanode/ui/lib/block-formatting';
import { keepsReferences } from '@colanode/ui/lib/block-selection';
import {
  readAlignment,
  readTextAlign,
  type BlockAlignment,
} from '@colanode/ui/lib/image-layout';

export const TEXT_ALIGN_BLOCKS: string[] = [
  EditorNodeTypes.Paragraph,
  EditorNodeTypes.Heading1,
  EditorNodeTypes.Heading2,
  EditorNodeTypes.Heading3,
];

// Text in a list stays beside its marker, and a cell aligns all it holds.
// The styles of `data-text-align` leave these out as well.
const OWN_LAYOUT: string[] = [
  EditorNodeTypes.ListItem,
  EditorNodeTypes.TaskItem,
  EditorNodeTypes.TableCell,
  EditorNodeTypes.TableHeader,
];

/** Set on the edit that aligns a block, so that it is undone on its own. */
export const BLOCK_ALIGNED = 'blockAligned';

/**
 * Files of every kind keep their alignment where images always had it. A
 * client that only aligns images then leaves it alone when it saves the page.
 */
const alignmentAttribute = (node: ProseMirrorNode) =>
  node.type.name === EditorNodeTypes.File ? 'imageAlign' : 'textAlign';

const canAlign = (doc: ProseMirrorNode, pos: number, node: ProseMirrorNode) => {
  if (node.type.spec.attrs?.[alignmentAttribute(node)] === undefined)
    return false;
  if (node.type.name === EditorNodeTypes.File) return true;
  const $pos = doc.resolve(pos);
  for (let depth = $pos.depth; depth > 0; depth--)
    if (OWN_LAYOUT.includes($pos.node(depth).type.name)) return false;
  // The first line of a toggle stands for the toggle.
  return $pos.parent.type.name !== EditorNodeTypes.Toggle || $pos.index() !== 0;
};

/** The alignment a block has now, or null when it cannot be aligned here. */
export const currentAlignment = (
  editor: Editor,
  id: string | null
): BlockAlignment | null => {
  const target = findFormattingBlock(editor, id);
  if (
    !editor.isEditable ||
    !target ||
    !canAlign(editor.state.doc, target.pos, target.node) ||
    // Whoever edits a shared page cannot change the files on it.
    (target.node.type.name === EditorNodeTypes.File && keepsReferences(editor))
  )
    return null;
  return (
    readAlignment(target.node.attrs[alignmentAttribute(target.node)]) ?? 'left'
  );
};

/** Unlike updateAttributes, this keeps the block selected. */
export const alignBlockAt = (
  view: EditorView,
  pos: number,
  alignment: BlockAlignment
) => {
  const node = view.state.doc.nodeAt(pos);
  if (!node) return;
  const name = alignmentAttribute(node);
  const value = name === 'textAlign' ? readTextAlign(alignment) : alignment;
  if (node.attrs[name] === value) return;
  view.dispatch(
    closeHistory(view.state.tr.setNodeAttribute(pos, name, value)).setMeta(
      BLOCK_ALIGNED,
      true
    )
  );
};

export const alignBlock = (
  editor: Editor,
  id: string | null,
  alignment: BlockAlignment
) => {
  const target = findFormattingBlock(editor, id);
  if (!target || !currentAlignment(editor, id)) return false;
  alignBlockAt(editor.view, target.pos, alignment);
  return true;
};
