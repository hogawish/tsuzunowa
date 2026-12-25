// Added in the Tsuzunowa fork.
import { Extension } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

import { EditorNodeTypes, resolveColumnWidths } from '@colanode/core';
import {
  type ColumnEdge,
  columnsKey,
} from '@colanode/ui/editor/extensions/columns';
import { MIN_COLUMN_WIDTH } from '@colanode/ui/lib/column-widths';

/** Set on the edit that changes widths, so that it is undone on its own. */
export const COLUMNS_RESIZED = 'columnsResized';

// How far past the middle of the gap a boundary reaches. It takes all of the
// gap before that: the handle of a block on the right appears over the gap, and
// would otherwise be in the way of a mouse that comes from the left.
const REACH = 5;
// A hand that shakes during a double click does not move anything.
const THRESHOLD = 3;
const RESIZING = 'data-column-resizing';

interface EdgeTarget {
  edge: ColumnEdge;
  columnIds: unknown[];
  sizes: number[];
}

const columnIds = (list: ProseMirrorNode) =>
  list.children.map((column) => column.attrs.id);

/** The boundary under the mouse. There is none where columns are stacked. */
const edgeAt = (view: EditorView, event: MouseEvent): EdgeTarget | null => {
  const grid = event.target;
  if (
    !view.editable ||
    !(grid instanceof HTMLElement) ||
    !grid.matches('[data-column-grid]') ||
    grid.closest('.ProseMirror') !== view.dom
  )
    return null;
  const boxes = Array.from(grid.children, (column) =>
    column.getBoundingClientRect()
  );
  const index = boxes.findIndex((box, position) => {
    const next = boxes[position + 1];
    return (
      next &&
      next.left >= box.right &&
      event.clientX >= box.right &&
      event.clientX <= (box.right + next.left) / 2 + REACH
    );
  });
  if (index === -1) return null;
  const list = view.state.doc.resolve(view.posAtDOM(grid, 0)).parent;
  if (
    list.type.name !== EditorNodeTypes.ColumnList ||
    list.childCount !== boxes.length ||
    !list.attrs.id
  )
    return null;
  return {
    edge: { listId: list.attrs.id, index },
    columnIds: columnIds(list),
    sizes: boxes.map(({ width }) => width),
  };
};

const showEdge = (view: EditorView, edge: ColumnEdge | null) => {
  const shown = columnsKey.getState(view.state)?.edge ?? null;
  if (
    shown?.listId === edge?.listId &&
    shown?.index === edge?.index &&
    !shown?.widths &&
    !edge?.widths
  )
    return;
  view.dispatch(view.state.tr.setMeta(columnsKey, edge));
};

/** Stores the widths in one edit, or none at all for equal columns. */
const storeWidths = (
  view: EditorView,
  { edge, columnIds: ids }: EdgeTarget,
  widths: number[] | null
) => {
  const tr = view.state.tr.setMeta(columnsKey, null);
  if (view.editable)
    view.state.doc.descendants((node, pos) => {
      if (node.isTextblock) return false;
      if (
        node.type.name !== EditorNodeTypes.ColumnList ||
        node.attrs.id !== edge.listId
      )
        return true;
      // Someone else may have changed the layout since the mouse went down.
      if (String(columnIds(node)) === String(ids))
        node.forEach((column, offset, index) => {
          const width = widths?.[index] ?? null;
          if (column.attrs.width !== width)
            tr.setNodeAttribute(pos + 1 + offset, 'width', width);
        });
      return false;
    });
  if (tr.docChanged) closeHistory(tr).setMeta(COLUMNS_RESIZED, true);
  view.dispatch(tr);
  // Undo works at once.
  if (tr.docChanged) view.focus();
};

const startResize = (view: EditorView, target: EdgeTarget, startX: number) => {
  const { edge, sizes } = target;
  const { index } = edge;
  const root = view.dom.ownerDocument;
  const page = root.documentElement;
  const events = new AbortController();
  const total = sizes[index]! + sizes[index + 1]!;
  const least = Math.min(MIN_COLUMN_WIDTH, total / 2);
  let moved: number[] | null = null;

  const end = () => {
    events.abort();
    page.removeAttribute(RESIZING);
  };
  const finish = () => {
    end();
    if (moved) storeWidths(view, target, resolveColumnWidths(moved));
  };
  const move = (event: MouseEvent) => {
    // The button was let go where the page could not see it.
    if (!event.buttons) return finish();
    const distance = event.clientX - startX;
    if (!moved && Math.abs(distance) < THRESHOLD) return;
    const left = Math.min(
      Math.max(sizes[index]! + distance, least),
      total - least
    );
    moved = [...sizes];
    moved.splice(index, 2, left, total - left);
    view.dispatch(
      view.state.tr.setMeta(columnsKey, { ...edge, widths: moved })
    );
  };
  const cancel = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    // Not also for the dialog that the page may be open in.
    event.preventDefault();
    event.stopPropagation();
    end();
    view.dispatch(view.state.tr.setMeta(columnsKey, null));
  };

  page.setAttribute(RESIZING, '');
  const options = { signal: events.signal, capture: true };
  root.addEventListener('mousemove', move, options);
  root.addEventListener('mouseup', finish, options);
  root.addEventListener('keydown', cancel, options);
  return end;
};

/** Drag the boundary between two columns; double-click it for equal widths. */
export const ColumnResizeExtension = Extension.create({
  name: 'columnResize',
  addProseMirrorPlugins() {
    let end: (() => void) | null = null;
    return [
      new Plugin({
        key: new PluginKey('columnResize'),
        view: () => ({ destroy: () => end?.() }),
        props: {
          handleDOMEvents: {
            mousemove: (view, event) => {
              // With a button down, text is being selected or something moved.
              if (!event.buttons)
                showEdge(view, edgeAt(view, event)?.edge ?? null);
              return false;
            },
            mouseleave: (view, event) => {
              if (!event.buttons) showEdge(view, null);
              return false;
            },
            mousedown: (view, event) => {
              const target = event.button === 0 ? edgeAt(view, event) : null;
              if (!target) return false;
              event.preventDefault();
              end?.();
              end = startResize(view, target, event.clientX);
              return true;
            },
            dblclick: (view, event) => {
              const target = edgeAt(view, event);
              if (!target) return false;
              event.preventDefault();
              storeWidths(view, target, null);
              return true;
            },
          },
        },
      }),
    ];
  },
});
