import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  ThreeColumnsCommand,
  TwoColumnsCommand,
} from '@colanode/ui/editor/commands/columns';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { IdExtension } from '@colanode/ui/editor/extensions/id';

import { DocumentRenderer } from '@colanode/ui/editor/renderers/document';

const extensions = [
  Document,
  Paragraph,
  Text,
  ColumnListNode,
  ColumnNode,
  IdExtension,
];

it.each([
  [TwoColumnsCommand, 2],
  [ThreeColumnsCommand, 3],
] as const)(
  'inserts $name, edits and reads the saved columns back into the editor',
  (command, count) => {
    const editor = new Editor({ extensions, content: '<p>/col</p>' });
    command.handler({ editor, range: { from: 1, to: 5 }, context: null });
    expect(editor.state.doc.firstChild?.type.name).toBe('columnList');
    expect(editor.state.doc.firstChild?.childCount).toBe(count);
    expect(editor.state.selection.$from.node(-1).type.name).toBe('column');
    editor.commands.insertContent('First column');

    const positions: number[] = [];
    editor.state.doc.firstChild?.forEach((_, offset) =>
      positions.push(offset + 3)
    );
    for (const [index, position] of positions.slice(1).reverse().entries()) {
      editor.commands.setTextSelection(position);
      editor.commands.insertContent('Column ' + (count - index));
    }
    expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');

    const content = editor.getJSON().content!;
    const blocks = mapContentsToBlocks('page', content, new Map());
    const saved = new YDoc();
    saved.update(richTextContentSchema, { type: 'rich_text', blocks });
    const reopened = new YDoc(saved.getEncodedState());
    const restored = buildEditorContent(
      'page',
      richTextContentSchema.parse(reopened.getObject())
    );
    const reader = new Editor({
      extensions,
      content: restored,
      editable: false,
      enableContentCheck: true,
    });
    expect(reader.state.doc.firstChild?.textContent).toBe(
      Array.from({ length: count }, (_, i) =>
        i ? 'Column ' + (i + 1) : 'First column'
      ).join('')
    );
    expect(
      reader.view.dom.querySelectorAll(
        '[data-column-grid] > [data-type="column"]'
      )
    ).toHaveLength(count);

    const shared = document.createElement('div');
    shared.innerHTML = renderToStaticMarkup(
      createElement(DocumentRenderer, { node: restored, keyPrefix: 'page' })
    );
    expect(
      [
        ...shared.querySelectorAll('[data-column-grid] > [data-type="column"]'),
      ].map((column) => column.textContent)
    ).toEqual(
      Array.from({ length: count }, (_, i) =>
        i ? 'Column ' + (i + 1) : 'First column'
      )
    );

    const pasted = new Editor({
      extensions,
      content: reader.getHTML(),
      enableContentCheck: true,
    });
    expect(pasted.getJSON()).toEqual(reader.getJSON());
    pasted.destroy();
    reader.destroy();
    editor.destroy();
  }
);

it('keeps the current paragraph and following block when the slash command is typed inline', () => {
  const editor = new Editor({
    extensions,
    content: '<p>Before /col after</p><p>Following</p>',
  });
  TwoColumnsCommand.handler({
    editor,
    range: { from: 8, to: 12 },
    context: null,
  });
  expect(
    editor.state.doc.content.content.map((node) => [
      node.type.name,
      node.textContent,
    ])
  ).toEqual([
    ['paragraph', 'Before  after'],
    ['columnList', ''],
    ['paragraph', 'Following'],
  ]);
  expect(editor.state.selection.$from.node(-1).type.name).toBe('column');
  editor.destroy();
});
