// Added in the Tsuzunowa fork.
import type { Editor } from '@tiptap/core';
import { Trash2 } from 'lucide-react';
import { useId } from 'react';

import { findNodePosById } from '@colanode/client/lib';
import type { LocalNode } from '@colanode/client/types';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
import {
  blocksTakenWith,
  deleteBlock,
  isReference,
  keepsReferences,
  REFERENCES_KEPT,
  showReferencesKept,
} from '@colanode/ui/lib/block-selection';

const FILES = ['file', 'tempFile'];

/** The sidebar lists a page, folder or database under a space or a page. */
const isInSidebar = (
  node: LocalNode,
  getNode: (id: string) => LocalNode | undefined
) => {
  let parent = node.parentId ? getNode(node.parentId) : undefined;
  while (parent?.type === 'page')
    parent = parent.parentId ? getNode(parent.parentId) : undefined;
  return parent?.type === 'space';
};

/** Blocks below the summary of a folded toggle, which are not in view. */
const countHidden = (
  editor: Editor,
  blocks: ReturnType<typeof blocksTakenWith>
) => {
  const hidden = new Set<number>();
  for (const { node, pos } of blocks) {
    if (node.type.name !== 'toggle') continue;
    const dom = editor.view.nodeDOM(pos);
    const toggle =
      dom instanceof HTMLElement &&
      (dom.matches('[data-type="toggle"]')
        ? dom
        : dom.querySelector<HTMLElement>('[data-type="toggle"]'));
    if (!toggle || toggle.dataset.open !== 'false') continue;
    const body = pos + 1 + node.firstChild!.nodeSize;
    for (const inner of blocks)
      if (
        inner.pos >= body &&
        inner.pos < pos + node.nodeSize &&
        (inner.node.isTextblock || inner.node.isAtom)
      )
        hidden.add(inner.pos);
  }
  return hidden.size;
};

/** Remove the block of a menu. Returns false when it has to stay. */
export const removeBlock = (editor: Editor, blockId: string | null) => {
  // The block may have moved while the menu was open.
  const pos = blockId ? findNodePosById(editor.state.doc, blockId) : null;
  if (!editor.isEditable || pos == null) return false;
  if (
    keepsReferences(editor) &&
    blocksTakenWith(editor.state.doc, pos).some(({ node }) => isReference(node))
  ) {
    showReferencesKept();
    return false;
  }
  const tr = deleteBlock(editor.state, pos);
  if (tr) editor.view.dispatch(tr);
  return !!tr;
};

export const RemoveBlockItem = ({
  editor,
  blockId,
  onDone,
}: {
  editor: Editor;
  blockId: string | null;
  onDone: () => void;
}) => {
  const { collections } = useWorkspace();
  const notesId = useId();
  const pos = blockId ? findNodePosById(editor.state.doc, blockId) : null;
  if (!editor.isEditable || pos == null) return null;

  const blocks = blocksTakenWith(editor.state.doc, pos);
  const references = blocks.filter(({ node }) => isReference(node));
  const refused = references.length > 0 && keepsReferences(editor);
  const getNode = (id: string) => collections?.nodes.get(id);

  const notes: string[] = [];
  const hidden = countHidden(editor, blocks);
  if (hidden > 0)
    notes.push(
      `Includes ${hidden} hidden ${hidden === 1 ? 'block' : 'blocks'} in a closed toggle.`
    );
  if (refused) {
    notes.push(REFERENCES_KEPT);
  } else {
    const listed = references.flatMap(({ node }) => {
      const found = FILES.includes(node.type.name)
        ? undefined
        : getNode(node.attrs.id);
      return found ? [found] : [];
    });
    const unlisted = listed.filter((node) => !isInSidebar(node, getNode));
    if (listed.length > unlisted.length)
      notes.push(
        'Embedded pages, folders and databases are kept in the sidebar.'
      );
    for (const node of unlisted)
      notes.push(
        `"${('name' in node && node.name) || 'Untitled'}" is kept, but the sidebar does not list it.`
      );
    if (references.some(({ node }) => FILES.includes(node.type.name)))
      notes.push('Files are kept, but the sidebar does not list them.');
  }

  return (
    <>
      <button
        type="button"
        role="menuitem"
        disabled={refused}
        aria-describedby={notes.length > 0 ? notesId : undefined}
        className="flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm text-destructive hover:bg-accent focus:bg-accent disabled:opacity-50"
        onClick={() => {
          removeBlock(editor, blockId);
          onDone();
        }}
      >
        <Trash2 className="size-4" />
        Delete
      </button>
      {notes.length > 0 && (
        <div id={notesId} className="px-2 pb-1.5 text-xs text-muted-foreground">
          {notes.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}
    </>
  );
};
