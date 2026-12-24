// Modified in the Tsuzunowa fork.
import { type Editor, Extension } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';

import { isReference } from '@colanode/ui/lib/block-selection';

const specialBlocks = ['page', 'file', 'database'];

/**
 * Erasing at the edge of a text would take an embedded item next to it. Show
 * what is there instead: the item is selected, and further presses keep it.
 */
const stopAtReference = (editor: Editor, side: 'before' | 'after') => {
  const { selection, doc, tr } = editor.state;
  const { $from, empty } = selection;
  const { parent, parentOffset } = $from;
  if (!empty || !parent.isTextblock) return false;
  // Backspace on an empty line erases that line, and the item stays.
  if (side === 'before' && !parent.content.size) return false;
  if (parentOffset !== (side === 'before' ? 0 : parent.content.size))
    return false;
  const $edge = doc.resolve(side === 'before' ? $from.before() : $from.after());
  const item = side === 'before' ? $edge.nodeBefore : $edge.nodeAfter;
  if (!item || !isReference(item)) return false;
  const pos = side === 'before' ? $edge.pos - item.nodeSize : $edge.pos;
  editor.view.dispatch(tr.setSelection(NodeSelection.create(doc, pos)));
  return true;
};

export const DeleteControlExtension = Extension.create({
  name: 'deleteControl',
  addKeyboardShortcuts() {
    return {
      Delete: ({ editor }) => stopAtReference(editor, 'after'),
      Backspace: ({ editor }) => {
        if (stopAtReference(editor, 'before')) return true;
        const { state } = editor;
        const { tr } = state;
        let result = false;
        state.doc.nodesBetween(
          tr.selection.$from.start(),
          tr.selection.$to.end(),
          (node) => {
            if (
              specialBlocks.includes(node.type.name) &&
              !(node.type.name === 'database' && node.attrs.sourceDatabaseId)
            ) {
              result = true;
            }
          }
        );
        return result;
      },
    };
  },
});
