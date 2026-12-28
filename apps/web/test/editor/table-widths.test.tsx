import { act, render } from '@testing-library/react';
import { type JSONContent } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { EditorContent, useEditor } from '@tiptap/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { TableNode } from '@colanode/ui/editor/extensions/table';
import { TableCellNode } from '@colanode/ui/editor/extensions/table-cell';
import { TableHeaderNode } from '@colanode/ui/editor/extensions/table-header';
import { TableRowNode } from '@colanode/ui/editor/extensions/table-row';
import { DocumentRenderer } from '@colanode/ui/editor/renderers/document';

vi.mock('@colanode/ui/hooks/use-copy-block-link', () => ({
  useCopyBlockLink: () => vi.fn(),
}));

const cell = (type: string, id: string, width?: number): JSONContent => ({
  type,
  attrs: { id, ...(width && { colwidth: [width] }) },
  content: [{ type: 'paragraph', attrs: { id: id + '-text' } }],
});
const table: JSONContent = {
  type: 'table',
  attrs: { id: 'table' },
  content: [
    {
      type: 'tableRow',
      attrs: { id: 'row' },
      content: [cell('tableHeader', 'head', 219), cell('tableCell', 'plain')],
    },
    {
      type: 'tableRow',
      attrs: { id: 'row2' },
      content: [cell('tableCell', 'wide', 219), cell('tableCell', 'slim', 65)],
    },
  ],
};

const Page = ({ content }: { content: JSONContent }) => {
  const editor = useEditor({
    extensions: [
      TiptapDocument,
      TiptapText,
      ParagraphNode,
      TableNode,
      TableRowNode,
      TableCellNode,
      TableHeaderNode,
      IdExtension,
    ],
    content,
    immediatelyRender: true,
  });
  return <EditorContent editor={editor} />;
};

const stored = () => {
  const blocks = mapContentsToBlocks('page', [table], new Map());
  const doc = new YDoc();
  doc.update(richTextContentSchema, { type: 'rich_text', blocks });
  const saved = doc.getObject() as Parameters<typeof buildEditorContent>[1];
  return buildEditorContent('page', saved);
};

it('opens a table with the widths its cells hold', async () => {
  const view = render(<Page content={stored()} />);
  await act(async () => {});
  const widths = Array.from(
    view.container.querySelectorAll('td,th'),
    (node) => node.innerHTML.match(/width: (\d+)px/)?.[1]
  );
  expect(widths).toEqual(['219', '100', '219', '65']);
});

it('keeps the widths on a shared page', () => {
  const markup = renderToStaticMarkup(
    <DocumentRenderer node={{ type: 'doc', content: [table] }} keyPrefix="p" />
  );
  const widths = [...markup.matchAll(/"width:(\d+)px/g)].map(([, px]) => px);
  expect(widths).toEqual(['219', '100', '219', '65']);
});
