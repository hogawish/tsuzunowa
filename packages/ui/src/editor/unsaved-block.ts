import type { Editor } from '@tiptap/core';
import { toast } from 'sonner';

/**
 * Takes the block of a new node out of the page again when the node is not
 * saved. The block would stay behind as a link to nothing.
 */
export const removeUnsavedBlock = (
  editor: Editor,
  id: string,
  saved: Promise<unknown>
) => {
  saved.catch((error: Error) => {
    toast.error(error.message);
    if (editor.isDestroyed) return;
    const { tr } = editor.state;
    editor.state.doc.descendants((node, pos) => {
      if (node.attrs.id !== id) return;
      tr.delete(tr.mapping.map(pos), tr.mapping.map(pos + node.nodeSize));
      return false;
    });
    if (tr.docChanged) editor.view.dispatch(tr);
  });
};
