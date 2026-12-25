import { mergeAttributes, Node } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { isEqual } from 'lodash-es';

import { EditorNodeTypes } from '@colanode/core';
import { columnTracks } from '@colanode/ui/lib/column-widths';

/** The boundary between two columns that is pointed at or dragged. */
export interface ColumnEdge {
  listId: string;
  /** The column on its left. */
  index: number;
  /** Shown instead of the stored widths while it is dragged. */
  widths?: number[];
}

interface ColumnsState {
  edge: ColumnEdge | null;
  decorations: DecorationSet;
}

export const columnsKey = new PluginKey<ColumnsState>('columns');

const decorate = (doc: ProseMirrorNode, edge: ColumnEdge | null) => {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) return false;
    if (node.type.name !== EditorNodeTypes.ColumnList) return true;
    const active = edge && edge.listId === node.attrs.id ? edge : null;
    const tracks = columnTracks(
      active?.widths?.length === node.childCount
        ? active.widths
        : node.children.map((column) => column.attrs.width)
    );
    if (tracks)
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          style: `--column-tracks: ${tracks}`,
        })
      );
    node.forEach((column, offset, index) => {
      if (!active || index !== active.index + 1) return;
      const start = pos + 1 + offset;
      decorations.push(
        Decoration.node(start, start + column.nodeSize, {
          'data-column-edge': '',
        })
      );
    });
    return true;
  });
  return DecorationSet.create(doc, decorations);
};

export const ColumnListNode = Node.create({
  name: EditorNodeTypes.ColumnList,
  group: 'block',
  content: 'column{2,}',
  isolating: true,
  parseHTML: () => [
    {
      tag: 'div[data-type="columnList"]',
      contentElement: '[data-column-grid]',
    },
  ],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'columnList' }),
    ['div', { 'data-column-grid': '' }, 0],
  ],
  // The widths belong to the columns, but the layout around them is what sets
  // them. It is not drawn again when only a column changes; a decoration is.
  addProseMirrorPlugins: () => [
    new Plugin<ColumnsState>({
      key: columnsKey,
      state: {
        init: (_, { doc }) => ({
          edge: null,
          decorations: decorate(doc, null),
        }),
        apply: (tr, value) => {
          const edge: ColumnEdge | null | undefined = tr.getMeta(columnsKey);
          if (edge === undefined && !tr.docChanged) return value;
          const next = edge === undefined ? value.edge : edge;
          return { edge: next, decorations: decorate(tr.doc, next) };
        },
      },
      props: {
        decorations: (state) => columnsKey.getState(state)?.decorations,
      },
    }),
  ],
});

export const ColumnNode = Node.create({
  name: EditorNodeTypes.Column,
  content: 'block+',
  isolating: true,
  addAttributes: () => ({
    // A share of the row; see resolveColumnWidths.
    width: {
      default: null,
      keepOnSplit: false,
      parseHTML: (element) =>
        Number(element.getAttribute('data-column-width')) || null,
      renderHTML: ({ width }) =>
        typeof width === 'number' ? { 'data-column-width': width } : {},
    },
  }),
  parseHTML: () => [{ tag: 'div[data-type="column"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'column' }),
    0,
  ],
  // Without this, a new width draws the column again, and with it everything
  // in it: embedded databases would load anew.
  addNodeView:
    () =>
    ({ node, HTMLAttributes }) => {
      let current = node;
      const dom = document.createElement('div');
      const attributes = mergeAttributes(HTMLAttributes, {
        'data-type': 'column',
      });
      for (const [name, value] of Object.entries(attributes))
        dom.setAttribute(name, String(value));
      return {
        dom,
        contentDOM: dom,
        update: (next) => {
          const { width } = next.attrs;
          if (
            next.type !== current.type ||
            !isEqual({ ...current.attrs, width }, next.attrs)
          )
            return false;
          current = next;
          if (typeof width === 'number')
            dom.setAttribute('data-column-width', String(width));
          else dom.removeAttribute('data-column-width');
          return true;
        },
      };
    },
});
