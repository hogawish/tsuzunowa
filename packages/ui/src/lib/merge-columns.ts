import { Editor } from '@tiptap/core';
import { Fragment, Node as PMNode } from '@tiptap/pm/model';
import { Selection } from '@tiptap/pm/state';

import { EditorNodeTypes } from '@colanode/core';
import { findFormattingBlock } from '@colanode/ui/lib/block-formatting';

// The innermost column layout around a block, or the block itself when it is
// one. The handle only ever points at blocks inside a column, so the layout
// has to be found from there.
const findColumnList = (
  editor: Editor,
  blockId: string | null
): { node: PMNode; pos: number } | null => {
  const target = findFormattingBlock(editor, blockId);
  if (!target) return null;
  if (target.node.type.name === EditorNodeTypes.ColumnList) return target;

  const $pos = editor.state.doc.resolve(target.pos);
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (node.type.name === EditorNodeTypes.ColumnList)
      return { node, pos: $pos.before(depth) };
  }
  return null;
};

// A column cannot hold nothing, so one without content holds blank paragraphs.
const isEmptyColumn = (column: PMNode) =>
  column.children.every(
    (block) =>
      block.type.name === EditorNodeTypes.Paragraph && block.content.size === 0
  );

export const isInColumns = (editor: Editor, blockId: string | null) =>
  findColumnList(editor, blockId) !== null;

// Put the blocks of every column under one another, in reading order, where
// the layout was. The blocks themselves move as they are and keep their IDs.
export const mergeColumns = (editor: Editor, blockId: string | null) => {
  const layout = findColumnList(editor, blockId);
  if (!editor.isEditable || !layout) return false;

  let content = Fragment.empty;
  layout.node.forEach((column) => {
    if (!isEmptyColumn(column)) content = content.append(column.content);
  });
  // Nothing in any column: leave one line to write on.
  if (!content.size)
    content = Fragment.from(layout.node.firstChild!.firstChild!);

  const { tr } = editor.state;
  const $pos = tr.doc.resolve(layout.pos);
  if (!$pos.parent.canReplace($pos.index(), $pos.index() + 1, content))
    return false;
  tr.replaceWith(layout.pos, layout.pos + layout.node.nodeSize, content);

  // Leave a caret, not a selected block: the editor takes focus back so that
  // undo works at once, and typing over a selected block would replace it.
  let caret = layout.pos;
  tr.doc.descendants((node, pos) => {
    if (node.attrs.id === blockId) caret = pos;
  });
  const $caret = tr.doc.resolve(caret);
  const selection =
    Selection.findFrom($caret, 1, true) ?? Selection.findFrom($caret, -1, true);
  if (selection) tr.setSelection(selection);

  editor.view.dispatch(tr);
  editor.view.focus();
  return true;
};
