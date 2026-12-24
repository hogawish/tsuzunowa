import type { Editor } from '@tiptap/core';
import type { Slice } from '@tiptap/pm/model';
import { NodeSelection, Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { DragEvent as ReactDragEvent } from 'react';

import { EditorNodeTypes } from '@colanode/core';
import { selectedBlockSlice } from '@colanode/ui/lib/block-indent';
import { startDragAutoScroll } from '@colanode/ui/lib/drag-auto-scroll';

/** The page or the modal this editor is in, never the page behind the modal. */
export const editorViewport = (view: EditorView) =>
  view.dom.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');

// These blocks stand for the one page, folder, ... with their ID. A copy would
// be an empty block, so holding the copy key while dragging moves them, too.
const REFERENCES: string[] = [
  EditorNodeTypes.Page,
  EditorNodeTypes.Folder,
  EditorNodeTypes.File,
  'database',
];
const hasReference = (slice: Slice) => {
  let found = false;
  slice.content.descendants((node) => {
    if (REFERENCES.includes(node.type.name)) found = true;
    return !found;
  });
  return found;
};

// There is only ever one drag at a time.
let moveOnly = false;
/** Whether the block that is being dragged must not be copied by the drop. */
export const isMoveOnlyDrag = () => moveOnly;

interface BlockDragOptions {
  /** What the pointer carries along. */
  image: Element;
  /** Runs once, when the drag was dropped, cancelled or lost. */
  onEnd?: () => void;
}

/**
 * Let the drag that is starting move the block at `pos`, with the blocks nested
 * under it, the way dragging it by its handle does.
 */
export const startBlockDrag = (
  view: EditorView,
  dataTransfer: DataTransfer,
  pos: number,
  { image, onEnd }: BlockDragOptions
) => {
  view.focus();
  view.dispatch(
    view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos))
  );

  const { doc: original, selection: selected } = view.state;
  const slice = selectedBlockSlice(view.state);
  const { dom, text } = view.serializeForClipboard(slice);

  dataTransfer.clearData();
  moveOnly = hasReference(slice);
  dataTransfer.effectAllowed = moveOnly ? 'move' : 'copyMove';
  dataTransfer.setData('text/html', dom.innerHTML);
  dataTransfer.setData('text/plain', text);
  dataTransfer.setDragImage(image, 0, 0);

  const dragging = { slice, move: true };
  view.dragging = dragging;

  const viewport = editorViewport(view);
  const stopAutoScroll = viewport ? startDragAutoScroll(viewport) : null;

  // A block that is moved is drawn again, so the element the drag came from can
  // be gone by the end of it. Listen where the end is always heard.
  const events = new AbortController();
  let release = selected;
  const end = () => {
    if (events.signal.aborted) return;
    events.abort();
    stopAutoScroll?.();
    // The drop itself is handled after this listener.
    setTimeout(() => {
      moveOnly = false;
      if (!view.isDestroyed) {
        if (view.dragging === dragging) view.dragging = null;
        // A block left selected would be replaced by the next key press.
        const { doc, tr } = view.state;
        const caret = Selection.findFrom(doc.resolve(0), 1, true);
        if (
          release instanceof NodeSelection &&
          view.state.selection instanceof NodeSelection &&
          (view.state.selection === release ||
            (release.node.attrs.id &&
              view.state.selection.node.type === release.node.type &&
              view.state.selection.node.attrs.id === release.node.attrs.id))
        ) {
          if (caret) view.dispatch(tr.setSelection(caret));
          view.dom.blur();
        }
      }
      onEnd?.();
    });
  };
  const options = { capture: true, signal: events.signal };
  window.addEventListener(
    'drop',
    (event) => {
      // ProseMirror deletes the current selection before inserting the old
      // slice. A concurrent edit can change both sides of that transaction.
      const target = event.target;

      const otherEditor =
        target instanceof Element && target.closest('.ProseMirror');
      const sameEditor = otherEditor === view.dom;
      if (
        (sameEditor &&
          (view.isDestroyed ||
            !view.editable ||
            view.state.doc !== original ||
            !view.state.selection.eq(selected))) ||
        (!sameEditor && moveOnly && otherEditor)
      ) {
        event.preventDefault();
        event.stopPropagation();
      } else if (sameEditor) {
        // Capture the exact selection left by the editor's drop handler.
        // Copies receive new IDs and moves can change indentation. A remote
        // mapping may recreate this selection at another position.
        const dom = view.dom;
        const remember = (drop: Event) => {
          if (drop !== event || view.isDestroyed || view.state.doc === original)
            return;
          const next = view.state.selection;
          if (
            next instanceof NodeSelection &&
            selected instanceof NodeSelection &&
            next.node.type === selected.node.type &&
            drop.defaultPrevented
          )
            release = next;
        };
        dom.addEventListener('drop', remember, { once: true });
        setTimeout(() => dom.removeEventListener('drop', remember));
      }
      end();
    },
    options
  );
  window.addEventListener('dragend', end, options);
  window.addEventListener('pointerdown', end, options);
  return end;
};

/**
 * For the link a block is drawn as. A browser drags a link by itself, and
 * dropping one adds its address to the text; in an editor the block moves.
 * Readers keep the drag of the browser, since nothing can be dropped there.
 */
export const dragBlockByLink =
  (editor: Editor, getPos: () => number | undefined) =>
  (event: ReactDragEvent<HTMLElement>) => {
    if (!editor.isEditable) return;
    const pos = getPos();
    if (pos === undefined) {
      event.preventDefault();
      return;
    }
    startBlockDrag(editor.view, event.dataTransfer, pos, {
      image: event.currentTarget,
    });
  };
