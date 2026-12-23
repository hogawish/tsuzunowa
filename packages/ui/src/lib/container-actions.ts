import type { Editor, Range } from '@tiptap/core';
import { NodeRange } from '@tiptap/pm/model';
import { NodeSelection, Selection } from '@tiptap/pm/state';
import { findWrapping } from '@tiptap/pm/transform';

import { findFormattingBlock } from './block-formatting';
import {
  nestedBlockEnd,
  nestedEndIndex,
  nodeIndent,
  rebaseIndent,
} from './block-indent';
import { containerIcon } from './container';

// Keep a slash deletion and the wrap atomic. Include indented descendants
// after the final selected paragraph, just as the drag handle does.
export const wrapContainerSelection = (editor: Editor, slash?: Range) => {
  if (editor.isDestroyed || !editor.isEditable) return false;
  const type = editor.schema.nodes.blockquote;
  if (!type?.spec.attrs?.container) return false;
  const tr = editor.state.tr;
  if (slash) tr.delete(slash.from, slash.to);
  const { $from, $to } = tr.selection;
  const range = $from.blockRange($to);
  if (!range) return false;
  // A run that starts below a later sibling would be flattened inside the
  // wrapper and could not restore its original levels on unwrap.
  const level = nodeIndent(range.parent.child(range.startIndex));
  for (let i = range.startIndex + 1; i < range.endIndex; i++) {
    if (nodeIndent(range.parent.child(i)) < level) return false;
  }
  const end = nestedEndIndex(range.parent, range.startIndex, range.endIndex);
  const run = new NodeRange(
    $from,
    tr.doc.resolve($from.posAtIndex(end, range.depth)),
    range.depth
  );
  const wrapping = findWrapping(run, type, { container: true, icon: '💡' });
  if (!wrapping) return false;
  tr.wrap(run, wrapping);
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
};

export const editContainer = (
  editor: Editor,
  id: string | null,
  action: 'wrap' | 'unwrap' | 'icon' | 'delete',
  icon?: string
) => {
  const target = findFormattingBlock(editor, id);
  const type = editor.schema.nodes.blockquote;
  if (!target || !type?.spec.attrs?.container || !editor.isEditable)
    return false;
  const { node, pos } = target;
  const { doc, tr } = editor.state;
  const start = doc.resolve(pos);
  const inside = node.type === type && node.attrs.container === true;
  if (action === 'wrap') {
    if (inside) return false;
    const end = nestedBlockEnd(doc, pos);
    const content = rebaseIndent(doc.slice(pos, end).content, 0);
    if (
      !type.validContent(content) ||
      !start.parent.canReplaceWith(
        start.index(),
        doc.resolve(end).index(),
        type
      )
    )
      return false;
    tr.replaceWith(
      pos,
      end,
      type.create(
        { container: true, icon: '💡', indent: nodeIndent(node) },
        content
      )
    );
  } else {
    if (!inside) return false;
    if (action === 'delete') {
      tr.setSelection(NodeSelection.create(doc, pos)).deleteSelection();
    } else if (action === 'icon') {
      if (icon && !containerIcon(icon)) return false;
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, icon: icon || null });
    } else {
      const children = nodeIndent(node)
        ? rebaseIndent(node.content, nodeIndent(node))
        : node.content;
      if (!start.parent.canReplace(start.index(), start.index() + 1, children))
        return false;
      tr.replaceWith(pos, pos + node.nodeSize, children);
    }
  }
  if (action !== 'delete')
    tr.setSelection(Selection.near(tr.doc.resolve(pos + 1)));
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
};
