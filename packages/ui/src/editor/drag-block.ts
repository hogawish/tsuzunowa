import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode, Slice } from '@tiptap/pm/model';
import { NodeSelection, Selection } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import type { DragEvent as ReactDragEvent } from 'react';
import { toast } from 'sonner';

import { findNodePosById } from '@colanode/client/lib';
import { EditorNodeTypes } from '@colanode/core';
import {
  nestedBlockEnd,
  selectedBlockSlice,
} from '@colanode/ui/lib/block-indent';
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

let aim: { view: EditorView; pos: number } | null = null;
/**
 * Where the block that is being dropped goes, if the page has changed since the
 * pointer last moved: what is under the pointer now is not what was aimed at.
 */
export const aimedAt = (view: EditorView) =>
  aim?.view === view ? aim.pos : null;

export const showNotMoved = () =>
  toast.info(
    'The block was not moved. Someone else changed it, or the place you dropped it, at the same time.',
    { id: 'block-not-moved' }
  );

const idOf = (node: ProseMirrorNode | null | undefined): string | null =>
  typeof node?.attrs.id === 'string' ? node.attrs.id : null;

/** The blocks around a position. They keep their IDs when the page changes. */
const readSpot = (doc: ProseMirrorNode, pos: number) => {
  const $pos = doc.resolve(pos);
  return {
    parentId: idOf($pos.parent),
    aboveId: idOf($pos.nodeBefore),
    belowId: idOf($pos.nodeAfter),
  };
};

/** The same position in a page that has changed, or null if it is gone. */
const findSpot = (doc: ProseMirrorNode, spot: ReturnType<typeof readSpot>) => {
  const find = (id: string | null) => {
    const pos = id && findNodePosById(doc, id);
    return typeof pos === 'number' &&
      idOf(doc.resolve(pos).parent) === spot.parentId
      ? pos
      : null;
  };
  const above = find(spot.aboveId);
  if (above !== null) return above + doc.nodeAt(above)!.nodeSize;
  return find(spot.belowId);
};

/** Whether someone else put the block with this ID somewhere else. */
const wasMoved = (
  id: string,
  before: ProseMirrorNode,
  now: ProseMirrorNode
) => {
  const read = (doc: ProseMirrorNode) => {
    const { parent } = doc.resolve(findNodePosById(doc, id)!);
    return { parentId: idOf(parent), ids: parent.children.map(idOf) };
  };
  const [old, current] = [read(before), read(now)];
  if (old.parentId !== current.parentId) return true;
  // Blocks that were added or deleted next to it do not count as a move.
  const around = (ids: (string | null)[], others: (string | null)[]) => {
    const both = ids.filter((other) => other && others.includes(other));
    const index = both.indexOf(id);
    return [both[index - 1], both[index + 1]];
  };
  const [above, below] = around(old.ids, current.ids);
  const [nowAbove, nowBelow] = around(current.ids, old.ids);
  return above !== nowAbove && below !== nowBelow;
};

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
  const id = selected instanceof NodeSelection ? idOf(selected.node) : null;
  let target:
    | (ReturnType<typeof readSpot> & { doc: ProseMirrorNode; own: boolean })
    | null = null;

  /**
   * Pick the block and the place for it out of the page as it is now. Others
   * may have written since the drag began, and every change of theirs replaces
   * the content. Returns null if there is nothing left to do.
   */
  const catchUp = (): 'ready' | 'stay' | null => {
    const { doc, tr } = view.state;
    const from = id && findNodePosById(doc, id);
    if (typeof from !== 'number' || !id || wasMoved(id, original, doc))
      return null;
    let pos: number | null = null;
    if (target && target.doc !== doc) {
      if (target.own) return 'stay';
      pos = findSpot(doc, target);
      // The place can also have gone into the block, or under it.
      if (pos === null || (pos >= from && pos <= nestedBlockEnd(doc, from)))
        return null;
    }
    view.dispatch(tr.setSelection(NodeSelection.create(doc, from)));
    dragging.slice = selectedBlockSlice(view.state);
    moveOnly = hasReference(dragging.slice);
    release = view.state.selection as NodeSelection;
    aim = pos === null ? null : { view, pos };
    return 'ready';
  };
  const end = () => {
    if (events.signal.aborted) return;
    events.abort();
    stopAutoScroll?.();
    // The drop itself is handled after this listener.
    setTimeout(() => {
      moveOnly = false;
      aim = null;
      if (!view.isDestroyed) {
        if (view.dragging === dragging) view.dragging = null;
        // A block left selected would be replaced by the next key press.
        const { doc, tr } = view.state;
        const caret = Selection.findFrom(doc.resolve(0), 1, true);
        if (
          view.state.selection === release ||
          (release instanceof NodeSelection &&
            view.state.selection instanceof NodeSelection &&
            release.node.attrs.id &&
            view.state.selection.node.type === release.node.type &&
            view.state.selection.node.attrs.id === release.node.attrs.id)
        ) {
          if (caret) view.dispatch(tr.setSelection(caret));
          view.dom.blur();
        }
      }
      onEnd?.();
    });
  };
  const options = { capture: true, signal: events.signal };
  const editorAt = (event: Event) =>
    event.target instanceof Element && event.target.closest('.ProseMirror');
  window.addEventListener(
    'dragover',
    (event) => {
      target = null;
      if (view.isDestroyed || editorAt(event) !== view.dom) return;
      const { doc } = view.state;
      const coords = view.posAtCoords({
        left: event.clientX,
        top: event.clientY,
      });
      const pos = coords && dropPoint(doc, coords.pos, dragging.slice);
      if (pos === null || doc.resolve(pos).parent.inlineContent) return;
      const from = id && findNodePosById(doc, id);
      target = {
        ...readSpot(doc, pos),
        doc,
        own:
          typeof from === 'number' &&
          pos >= from &&
          pos <= nestedBlockEnd(doc, from),
      };
    },
    options
  );
  window.addEventListener(
    'drop',
    (event) => {
      const otherEditor = editorAt(event);
      const sameEditor = otherEditor === view.dom;
      let refused = !sameEditor && moveOnly && !!otherEditor;
      if (sameEditor) {
        refused = view.isDestroyed || !view.editable;
        // ProseMirror deletes the current selection before inserting the old
        // slice. A concurrent edit can change both sides of that transaction.
        if (
          !refused &&
          (view.state.doc !== original || !view.state.selection.eq(selected))
        ) {
          const found = catchUp();
          refused = found !== 'ready';
          if (!found) showNotMoved();
        }
      }
      if (refused) {
        event.preventDefault();
        event.stopPropagation();
      } else if (sameEditor) {
        // Capture the exact selection left by the editor's drop handler.
        // Copies receive new IDs and moves can change indentation. A remote
        // mapping may recreate this selection at another position.
        const dom = view.dom;
        const dropped = view.state.doc;
        const remember = (drop: Event) => {
          if (drop !== event || view.isDestroyed || view.state.doc === dropped)
            return;
          const next = view.state.selection;
          // Multiple pasted blocks are selected as a text range. Only
          // clear that exact selection, never a later user selection.
          if (drop.defaultPrevented && !next.empty) release = next;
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
