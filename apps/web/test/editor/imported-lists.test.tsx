import { render } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import { strToU8, zipSync } from 'fflate';
import { afterEach, expect, it } from 'vitest';

import {
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import { richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import {
  AutoJoiner,
  BulletListNode,
  DocumentNode,
  IdExtension,
  ListItemNode,
  OrderedListNode,
  ParagraphNode,
  TaskItemNode,
  TaskListNode,
  TextNode,
} from '@colanode/ui/editor/extensions';
import { OrderedListRenderer } from '@colanode/ui/editor/renderers/ordered-list';
import { renderNotionExportDocument } from '@colanode/ui/lib/notion-export-document';
import { previewNotionZip } from '@colanode/ui/lib/notion-import';

const editors: Editor[] = [];
const create = (content: JSONContent[]) => {
  const editor = new Editor({
    extensions: [
      DocumentNode,
      TextNode,
      ParagraphNode,
      BulletListNode,
      OrderedListNode,
      ListItemNode,
      TaskListNode,
      TaskItemNode,
      IdExtension,
      AutoJoiner,
    ],
    content: { type: 'doc', content },
    enableContentCheck: true,
  });
  editors.push(editor);
  return editor;
};
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

const line = (text: string): JSONContent => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});
const ordered = (
  attrs: Record<string, unknown>,
  ...lines: string[]
): JSONContent => ({
  type: 'orderedList',
  attrs,
  content: lines.map((text) => ({ type: 'listItem', content: [line(text)] })),
});
const task = (
  checked: boolean,
  text: string,
  ...children: JSONContent[]
): JSONContent => ({
  type: 'taskItem',
  attrs: { checked },
  content: [line(text), ...children],
});

it('edits a to-do that holds other blocks', () => {
  const editor = create([
    {
      type: 'taskList',
      content: [
        task(true, 'Parent', line('Note'), {
          type: 'taskList',
          content: [task(true, 'Child')],
        }),
        task(false, 'Next'),
      ],
    },
  ]);
  const boxes = () =>
    Array.from(
      editor.view.dom.querySelectorAll<HTMLInputElement>('input'),
      (box) => box.checked
    );
  expect(boxes()).toEqual([true, true, false]);
  // Typing in the child leaves every state and the nesting as they were.
  let position = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.text === 'Child') position = pos;
  });
  editor.commands.insertContentAt(position, 'My ');
  expect(boxes()).toEqual([true, true, false]);
  const parent = editor.getJSON().content![0]!.content![0]!;
  expect(parent.content!.map((child) => child.type)).toEqual([
    'paragraph',
    'paragraph',
    'taskList',
  ]);
  expect(editor.getText({ blockSeparator: '|' })).toContain('My Child');
});

it('shows and keeps the first number and the kind of numbers of a list', () => {
  const editor = create([
    ordered({ start: 4 }, 'Four'),
    line('Between'),
    ordered({ type: 'a' }, 'a', 'b'),
  ]);
  const [first, second] = Array.from(editor.view.dom.querySelectorAll('ol'));
  expect(first!.start).toBe(4);
  expect(second!.type).toBe('a');
  const [list] = editor.getJSON().content!;
  const view = render(<OrderedListRenderer node={list!} keyPrefix={null} />);
  expect(view.container.querySelector('ol')!.start).toBe(4);
  const exported = renderNotionExportDocument(
    {
      id: 'page',
      name: 'Page',
      kind: 'page',
      children: [],
      files: [],
      nextOffset: null,
      content: {
        type: 'rich_text',
        blocks: mapContentsToBlocks(
          'page',
          editor.getJSON().content!,
          new Map()
        ),
      },
    },
    new Map(),
    (id) => 'https://example.com/' + id
  );
  expect(
    Array.from(exported.querySelectorAll('ol'), (ol) => [ol.start, ol.type])
  ).toEqual(
    expect.arrayContaining([
      [4, ''],
      [1, 'a'],
    ])
  );
});

it('keeps an imported explicit restart after editing away the intervening paragraph', () => {
  const plan = previewNotionZip(
    zipSync({
      'Page.html': strToU8(
        '<ol start="4"><li>Four</li></ol><p>Between</p><ol start="1"><li>One again</li></ol>'
      ),
    })
  );
  const document = new YDoc();
  document.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: mapContentsToBlocks('page', plan.items[0]!.body, new Map()),
  });
  const remote = new YDoc(encodeState(document.getState()));
  const loaded = buildEditorContent('page', remote.getObject());
  const editor = create(loaded.content!);
  expect(editor.getJSON().content![2]!.attrs?.preserveStart).toBe(true);
  const at = editor.state.doc.child(0).nodeSize;
  editor.commands.deleteRange({
    from: at,
    to: at + editor.state.doc.child(1).nodeSize,
  });
  expect(
    editor
      .getJSON()
      .content!.map((list) => [list.attrs!.start, list.content!.length])
  ).toEqual([
    [4, 1],
    [1, 1],
  ]);
});

it('joins only the numbers that carry on when the text between goes away', () => {
  const lists = (...content: JSONContent[]) => {
    const editor = create(content);
    const between = editor.state.doc.child(0).nodeSize;
    editor.commands.deleteRange({
      from: between,
      to: between + editor.state.doc.child(1).nodeSize,
    });
    return editor
      .getJSON()
      .content!.map((list) => [list.attrs!.start, list.content!.length]);
  };
  expect(
    lists(ordered({}, 'One'), line('Between'), ordered({ start: 2 }, 'Two'))
  ).toEqual([[1, 2]]);
  expect(
    lists(ordered({}, 'One'), line('Between'), ordered({}, 'Two'))
  ).toEqual([[1, 2]]);
  expect(
    lists(ordered({}, 'One'), line('Between'), ordered({ start: 9 }, 'Nine'))
  ).toEqual([
    [1, 1],
    [9, 1],
  ]);
});
