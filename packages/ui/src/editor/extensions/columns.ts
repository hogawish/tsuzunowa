import { mergeAttributes, Node } from '@tiptap/core';

import { EditorNodeTypes } from '@colanode/core';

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
});

export const ColumnNode = Node.create({
  name: EditorNodeTypes.Column,
  content: 'block+',
  isolating: true,
  parseHTML: () => [{ tag: 'div[data-type="column"]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-type': 'column' }),
    0,
  ],
});
