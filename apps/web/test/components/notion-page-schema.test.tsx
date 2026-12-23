import { getSchema } from '@tiptap/core';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { DOMSerializer } from '@tiptap/pm/model';
import { expect, it, vi } from 'vitest';

import { buildEditorContent } from '@colanode/client/lib';
import {
  richTextContentSchema,
  type Block,
  type RichTextContent,
  type NotionPageOutline,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  insertLocalRegion,
  localInline,
  normalizeRuns,
  notionRichText,
} from '@colanode/notion-migration/page-transfer';
import { BlockquoteNode } from '@colanode/ui/editor/extensions/blockquote';
import { BulletListNode } from '@colanode/ui/editor/extensions/bullet-list';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { Heading1Node } from '@colanode/ui/editor/extensions/heading1';
import { HighlightMark } from '@colanode/ui/editor/extensions/highlight';
import { ListItemNode } from '@colanode/ui/editor/extensions/list-item';
import { TableNode } from '@colanode/ui/editor/extensions/table';
import { TableCellNode } from '@colanode/ui/editor/extensions/table-cell';
import { TableHeaderNode } from '@colanode/ui/editor/extensions/table-header';
import { TableRowNode } from '@colanode/ui/editor/extensions/table-row';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';

// Views are not instantiated here; all content expressions/attributes below
// come from the actual editor extensions.
vi.mock('@colanode/ui/editor/views/toggle', () => ({
  ToggleNodeView: () => null,
}));
vi.mock('@colanode/ui/editor/views/table', () => ({
  TableNodeView: () => null,
}));
vi.mock('@colanode/ui/editor/views', () => ({
  TableCellNodeView: () => null,
  TableHeaderNodeView: () => null,
}));
const schema = getSchema([
  Document,
  Paragraph,
  Text,
  BlockquoteNode,
  BulletListNode,
  ListItemNode,
  Heading1Node,
  HighlightMark,
  ToggleNode,
  ColumnListNode,
  ColumnNode,
  TableNode,
  TableRowNode,
  TableCellNode,
  TableHeaderNode,
]);
const page = 'page';
const b = (id: string, type: string, parentId = page, index = 'a0'): Block => ({
  id,
  type,
  parentId,
  index,
  ...(type === 'paragraph' && { content: [{ type: 'text', text: id }] }),
});
const body = (blocks: Block[]): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(blocks.map((block) => [block.id, block])),
});
const heading: NotionPageOutline = {
  id: 'source',
  kind: 'heading_1',
  label: 'Heading',
  runs: [{ text: 'Heading' }],
  supported: true,
  children: [],
};
const list: NotionPageOutline = { ...heading, kind: 'bulleted_list_item' };
const paragraph: NotionPageOutline = { ...heading, kind: 'paragraph' };
const toggle = () =>
  body([
    b('toggle', 'toggle'),
    b('summary', 'paragraph', 'toggle'),
    b('detail', 'paragraph', 'toggle', 'a1'),
  ]);
const table = () =>
  body([
    b('table', 'table'),
    b('row', 'tableRow', 'table'),
    b('cell', 'tableCell', 'row'),
    b('text', 'paragraph', 'cell'),
  ]);
const columns = () =>
  body([
    b('columns', 'columnList'),
    b('c1', 'column', 'columns'),
    b('c2', 'column', 'columns', 'a1'),
    b('p1', 'paragraph', 'c1'),
    b('p2', 'paragraph', 'c2'),
  ]);
const checked = (value: RichTextContent) =>
  schema.nodeFromJSON(buildEditorContent(page, value)).check();
function insert(
  value: RichTextContent,
  source: NotionPageOutline,
  target: string,
  placement: 'before' | 'after'
) {
  let n = 0;
  return insertLocalRegion(
    value,
    page,
    source,
    target,
    placement,
    () => `copy-${++n}`
  ).body;
}

it.each([
  ['heading', heading],
  ['list', list],
] as const)(
  'rejects %s before the mandatory toggle summary paragraph',
  (_label, source) => {
    const original = toggle();
    expect(() => checked(original)).not.toThrow();
    expect(() => insert(original, source, 'summary', 'before')).toThrow(
      /first-child/
    );
    expect(() => checked(original)).not.toThrow();
  }
);
it.each([
  ['table', table, 'row'],
  ['table row', table, 'cell'],
  ['column list', columns, 'c1'],
] as const)(
  'rejects a generic block directly inside %s',
  (_label, fixture, target) => {
    const original = fixture();
    expect(() => checked(original)).not.toThrow();
    expect(() => insert(original, heading, target, 'before')).toThrow(
      /incompatible-insertion-parent/
    );
    expect(() => checked(original)).not.toThrow();
  }
);
it.each([
  ['toggle detail', toggle, 'summary', 'after'],
  ['table cell', table, 'text', 'before'],
  ['column', columns, 'p1', 'before'],
] as const)(
  'keeps the real %s parent schema valid through insertion and CRDT reload',
  (_label, fixture, target, placement) => {
    const original = fixture(),
      next = insert(original, heading, target, placement);
    expect(() => checked(next)).not.toThrow();
    for (const [id, block] of Object.entries(original.blocks))
      expect(next.blocks[id]).toEqual(block);
    const doc = new YDoc();
    doc.update(richTextContentSchema, next);
    const reloaded = richTextContentSchema.parse(
      new YDoc(doc.getState()).getObject()
    );
    expect(() => checked(reloaded)).not.toThrow();
  }
);
it('allows a paragraph before a toggle summary without invalidating the required first paragraph', () => {
  const original = toggle(),
    next = insert(original, paragraph, 'summary', 'before');
  expect(() => checked(next)).not.toThrow();
  expect(next.blocks.summary).toEqual(original.blocks.summary);
});
it('round-trips the real HighlightMark attribute through Push, Pull, schema and CRDT', () => {
  const local = [
    {
      type: 'text',
      text: 'Reviewed',
      marks: [{ type: 'highlight', attrs: { highlight: 'yellow' } }],
    },
  ];
  const normalized = normalizeRuns(local, 'local');
  expect(normalized.runs[0]?.highlight).toBe('yellow');
  const pushed = notionRichText(normalized.runs);
  expect(pushed[0]?.annotations.color).toBe('yellow_background');
  const pulled = localInline(normalizeRuns(pushed, 'notion').runs);
  expect(pulled[0]?.marks?.[0]?.attrs).toEqual({ highlight: 'yellow' });
  const value = body([{ ...b('highlight', 'paragraph'), content: pulled }]);
  const doc = new YDoc();
  doc.update(richTextContentSchema, value);
  const reloaded = richTextContentSchema.parse(
    new YDoc(doc.getState()).getObject()
  );
  const actual = schema.nodeFromJSON(buildEditorContent(page, reloaded));
  expect(() => actual.check()).not.toThrow();
  expect(actual.firstChild?.firstChild?.marks[0]?.attrs.highlight).toBe(
    'yellow'
  );
  const wrapper = document.createElement('div');
  wrapper.appendChild(
    DOMSerializer.fromSchema(schema).serializeFragment(actual.content)
  );
  expect(wrapper.querySelector('[data-highlight="yellow"]')).not.toBeNull();
});
