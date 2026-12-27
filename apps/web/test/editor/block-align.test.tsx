import { fireEvent, render, screen } from '@testing-library/react';
import { Editor, getSchema, type JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { duplicateContent } from '@colanode/client/lib/duplicate-content';
import { type RichTextContent, richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { FileBlock } from '@colanode/ui/components/files/file-block';
import { Heading1Command } from '@colanode/ui/editor/commands/heading1';
import { ParagraphCommand } from '@colanode/ui/editor/commands/paragraph';
import {
  BlockIndentExtension,
  BlockquoteNode,
  BlockSelectionExtension,
  BulletListNode,
  CodeBlockNode,
  ColumnListNode,
  ColumnNode,
  DocumentNode,
  FileNode,
  Heading1Node,
  Heading2Node,
  Heading3Node,
  IdExtension,
  ListItemNode,
  OrderedListNode,
  ParagraphNode,
  TableCellNode,
  TableHeaderNode,
  TableNode,
  TableRowNode,
  TaskItemNode,
  TaskListNode,
  TextAlignExtension,
  TextNode,
  ToggleNode,
} from '@colanode/ui/editor/extensions';
import { BlockFormatControls } from '@colanode/ui/editor/menus/block-format-controls';
import { NodeRenderer } from '@colanode/ui/editor/renderers/node';
import { alignBlock, currentAlignment } from '@colanode/ui/lib/block-align';
import {
  type BlockKind,
  convertBlock,
  findFormattingBlock,
} from '@colanode/ui/lib/block-formatting';

const file = vi.hoisted(() => ({ subtype: 'image' }));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<typeof import('@tanstack/react-db')>()),
  useLiveQuery: (_query: unknown, deps: string[]) => ({
    data: {
      type: 'file',
      id: deps[1],
      name: 'example',
      subtype: file.subtype,
      mimeType: 'application/octet-stream',
    },
    isLoading: false,
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user', collections: { nodes: {} } }),
}));
vi.mock('@colanode/ui/components/files/file-preview', () => ({
  FilePreview: () => <span>preview</span>,
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));

const text = (id: string, attrs = {}, type = 'paragraph'): JSONContent => ({
  type,
  attrs: { id, ...attrs },
  content: [{ type: 'text', text: id }],
});
const wrap = (type: string, id: string, ...content: JSONContent[]) => ({
  type,
  attrs: { id },
  content,
});

// The editor as it was before text could be aligned.
const known = [
  DocumentNode,
  TextNode,
  ParagraphNode,
  Heading1Node,
  Heading2Node,
  Heading3Node,
  BulletListNode,
  OrderedListNode,
  ListItemNode,
  TaskListNode,
  TaskItemNode,
  BlockquoteNode,
  CodeBlockNode,
  TableNode,
  TableRowNode,
  TableCellNode,
  TableHeaderNode,
  ToggleNode,
  ColumnListNode,
  ColumnNode,
  FileNode,
  IdExtension,
  BlockIndentExtension,
];

const editors: Editor[] = [];
const create = (
  content: JSONContent[],
  { editable = true, shared = false } = {}
) => {
  const editor = new Editor({
    extensions: [
      ...known,
      TextAlignExtension,
      ...(shared
        ? [BlockSelectionExtension.configure({ keepsReferences: true })]
        : []),
    ],
    content: { type: 'doc', content },
    editable,
  });
  editors.push(editor);
  editor.view.dom.scrollIntoView = vi.fn();
  return editor;
};
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
  file.subtype = 'image';
});

const attrsOf = (editor: Editor, id: string) =>
  findFormattingBlock(editor, id)!.node.attrs;
const blocksOf = (editor: Editor) =>
  mapContentsToBlocks('page', editor.getJSON().content!, new Map());
/** Stores a body and reads it again, as another device would. */
const reopen = (blocks: RichTextContent['blocks']) => {
  const doc = new YDoc();
  doc.update(richTextContentSchema, { type: 'rich_text', blocks });
  return richTextContentSchema.parse(
    new YDoc(doc.getEncodedState()).getObject()
  );
};

describe('the alignment in the block menu', () => {
  const content = [
    text('line'),
    text('title', {}, 'heading1'),
    text('second', {}, 'heading2'),
    text('third', {}, 'heading3'),
    wrap(
      'columnList',
      'layout',
      wrap('column', 'left', text('in-column')),
      wrap('column', 'right', text('other'))
    ),
    wrap('toggle', 'fold', text('fold-line'), text('in-toggle')),
    { type: 'file', attrs: { id: 'attachment' } },
    wrap(
      'bulletList',
      'bullets',
      wrap('listItem', 'bullet', text('in-bullet'), text('below-bullet'))
    ),
    wrap(
      'orderedList',
      'numbers',
      wrap('listItem', 'number', text('in-number'))
    ),
    wrap('taskList', 'tasks', {
      type: 'taskItem',
      attrs: { id: 'task', checked: false },
      content: [text('in-task')],
    }),
    wrap('blockquote', 'quote', text('in-quote')),
    wrap('codeBlock', 'code'),
    wrap(
      'table',
      'table',
      wrap('tableRow', 'row', wrap('tableCell', 'cell', text('in-cell')))
    ),
  ];

  it.each([
    'line',
    'title',
    'second',
    'third',
    'in-column',
    'in-toggle',
    'attachment',
  ])('is there for %s', (id) =>
    expect(currentAlignment(create(content), id)).toBe('left')
  );
  it.each([
    'bullets',
    'bullet',
    'in-bullet',
    'below-bullet',
    'in-number',
    'task',
    'in-task',
    'fold',
    'fold-line',
    'quote',
    'code',
    'table',
    'in-cell',
    'layout',
    null,
  ])('is not there for %s', (id) => {
    const editor = create(content);
    expect(currentAlignment(editor, id)).toBeNull();
    expect(alignBlock(editor, id, 'right')).toBe(false);
  });
  it('is not there for somebody who can only read', () => {
    const editor = create(content, { editable: false });
    render(
      <BlockFormatControls editor={editor} blockId="line" onApplied={vi.fn()} />
    );
    expect(screen.queryByRole('group', { name: 'Alignment' })).toBeNull();
    expect(alignBlock(editor, 'line', 'right')).toBe(false);
  });
  it('leaves the files of a shared page out, which are not saved from there', () => {
    const editor = create(content, { shared: true });
    expect(currentAlignment(editor, 'attachment')).toBeNull();
    expect(currentAlignment(editor, 'line')).toBe('left');
  });

  it('marks the alignment a block has and changes only that block', () => {
    const editor = create([
      text('a', { textAlign: 'right' }),
      text('b'),
      { type: 'file', attrs: { id: 'f', imageAlign: 'center' } },
    ]);
    const done = vi.fn();
    const menu = (id: string) => (
      <BlockFormatControls editor={editor} blockId={id} onApplied={done} />
    );
    const checked = () =>
      screen
        .getAllByRole('menuitemradio', { name: /^Align/ })
        .filter((item) => item.getAttribute('aria-checked') === 'true')
        .map((item) => item.getAttribute('aria-label'));
    const { rerender } = render(menu('a'));
    expect(checked()).toEqual(['Align right']);
    rerender(menu('f'));
    expect(checked()).toEqual(['Align center']);
    rerender(menu('b'));
    expect(checked()).toEqual(['Align left']);
    fireEvent.click(
      screen.getByRole('menuitemradio', { name: 'Align center' })
    );
    expect(done).toHaveBeenCalledOnce();
    expect(attrsOf(editor, 'b').textAlign).toBe('center');
    expect(attrsOf(editor, 'a').textAlign).toBe('right');
    expect(attrsOf(editor, 'f').imageAlign).toBe('center');
  });
});

describe('a stored alignment', () => {
  it('survives saving, reopening and a copy of the page', () => {
    const editor = create([
      text('a'),
      text('b', {}, 'heading2'),
      { type: 'file', attrs: { id: 'f', imageWidth: '50%' } },
    ]);
    alignBlock(editor, 'a', 'center');
    alignBlock(editor, 'b', 'right');
    alignBlock(editor, 'f', 'right');
    const stored = reopen(blocksOf(editor));
    const expected = [
      { textAlign: 'center' },
      { textAlign: 'right' },
      { imageAlign: 'right', imageWidth: '50%' },
    ];
    expect(buildEditorContent('page', stored).content).toMatchObject(
      expected.map((attrs) => ({ attrs }))
    );
    const copy = duplicateContent({
      workspaceId: 'workspace',
      sourceId: 'page',
      targetId: 'copy',
      content: stored,
      fileIds: new Map([['f', 'g']]),
    });
    expect(buildEditorContent('copy', copy).content).toMatchObject(
      expected.map((attrs) => ({ attrs }))
    );
  });

  it('is absent from a page nobody aligned, which is saved as it was', () => {
    const editor = create([text('a'), text('b', {}, 'heading1')]);
    alignBlock(editor, 'a', 'right');
    alignBlock(editor, 'a', 'left');
    for (const block of Object.values(blocksOf(editor)))
      expect(block.attrs).not.toHaveProperty('textAlign');
  });

  it('is ignored when it is none of the known ones', () => {
    const editor = create([text('a', { textAlign: 'justify' })]);
    expect(currentAlignment(editor, 'a')).toBe('left');
    expect(editor.getHTML()).not.toContain('data-text-align');
  });

  it('stays through every way of changing text and headings', () => {
    const editor = create([text('a', { textAlign: 'center' })]);
    for (const kind of [
      'heading1',
      'heading2',
      'heading3',
      'paragraph',
    ] as BlockKind[]) {
      expect(convertBlock(editor, 'a', kind)).toBe(true);
      expect(attrsOf(editor, 'a').textAlign).toBe('center');
    }
    const range = { from: 1, to: 1 };
    editor.commands.setTextSelection(1);
    Heading1Command.handler({ editor, range } as never);
    expect(editor.state.doc.firstChild).toMatchObject({
      type: { name: 'heading1' },
      attrs: { textAlign: 'center' },
    });
    ParagraphCommand.handler({ editor, range } as never);
    expect(editor.state.doc.firstChild).toMatchObject({
      type: { name: 'paragraph' },
      attrs: { textAlign: 'center' },
    });
  });

  it.each([
    ['#', 'heading1'],
    ['##', 'heading2'],
    ['###', 'heading3'],
  ])('stays when %s makes a heading', (marker, type) => {
    const editor = create([text('a', { textAlign: 'right' })]);
    editor.view.dispatch(editor.state.tr.insertText(marker, 1));
    const at = 1 + marker.length;
    editor.commands.setTextSelection(at);
    const handled = editor.view.someProp('handleTextInput', (handle) =>
      handle(editor.view, at, at, ' ', () => editor.state.tr)
    );
    expect(handled).toBe(true);
    const block = editor.state.doc.firstChild!;
    expect(block.type.name).toBe(type);
    expect(block.textContent).toBe('a');
    expect(block.attrs.textAlign).toBe('right');
  });

  it('does not follow text into a list or the line of a toggle', () => {
    for (const kind of ['bulletList', 'taskList', 'toggle'] as BlockKind[]) {
      const editor = create([text('a', { textAlign: 'center' })]);
      expect(convertBlock(editor, 'a', kind)).toBe(true);
      expect(JSON.stringify(blocksOf(editor))).not.toContain('textAlign');
    }
  });

  it('continues on the next line', () => {
    const editor = create([text('a', { textAlign: 'center' })]);
    editor.commands.setTextSelection(2);
    editor.commands.splitBlock();
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.lastChild!.attrs.textAlign).toBe('center');
  });

  it('is copied and pasted, but not taken from text of other programs', () => {
    const editor = create([text('a', { textAlign: 'center' }), text('b')]);
    const { dom } = editor.view.serializeForClipboard(
      editor.state.doc.slice(0, editor.state.doc.firstChild!.nodeSize)
    );
    const html = dom.innerHTML;
    const target = create([text('c')]);
    target.commands.insertContentAt(
      0,
      html + '<p style="text-align: right" align="right">Elsewhere</p>'
    );
    expect(
      target.state.doc.children.map((node) => [
        node.textContent,
        node.attrs.textAlign,
      ])
    ).toEqual([
      ['a', 'center'],
      ['Elsewhere', null],
      ['c', null],
    ]);
  });
});

it('costs only the alignment of text when an older editor saves the page', () => {
  const editor = create([
    text('a', { textAlign: 'center', blockBackground: 'blue' }),
    text('b', { textAlign: 'right' }, 'heading1'),
    { type: 'file', attrs: { id: 'video', imageAlign: 'right' } },
  ]);
  const before = blocksOf(editor);
  const opened = getSchema(known).nodeFromJSON(
    buildEditorContent('page', reopen(before))
  );
  opened.check();
  const after = mapContentsToBlocks(
    'page',
    opened.toJSON().content,
    new Map(Object.values(before).map(({ id, index }) => [id, index]))
  );
  const doc = new YDoc();
  doc.update(richTextContentSchema, { type: 'rich_text', blocks: before });
  doc.update(richTextContentSchema, { type: 'rich_text', blocks: after });
  const { blocks } = doc.getObject<RichTextContent>();
  const expected = reopen(before).blocks;
  for (const block of Object.values(expected)) delete block.attrs?.textAlign;
  expect(blocks).toEqual(expected);
  expect(blocks.video!.attrs!.imageAlign).toBe('right');
});

describe('the place of a file', () => {
  const box = (subtype: string, imageAlign?: 'left' | 'center' | 'right') => {
    file.subtype = subtype;
    const { container, unmount } = render(
      <FileBlock id="f" imageLayout={{ imageAlign }} />
    );
    const { className, style } = container.querySelector('a')!
      .firstElementChild as HTMLElement;
    const result = {
      left: style.marginLeft,
      right: style.marginRight,
      fits: className.includes('w-fit'),
    };
    unmount();
    return result;
  };

  it.each(['video', 'audio', 'pdf', 'other'])('moves a %s file', (subtype) => {
    const fits = subtype === 'pdf' || subtype === 'other';
    expect(box(subtype, 'center')).toEqual({
      left: 'auto',
      right: 'auto',
      fits,
    });
    expect(box(subtype, 'right')).toEqual({ left: 'auto', right: '0px', fits });
    // As it was before other files than images could be moved.
    for (const align of ['left', undefined] as const)
      expect(box(subtype, align)).toEqual({ left: '', right: '', fits: false });
  });

  it('leaves images where they were', () => {
    expect(box('image')).toEqual({ left: '0px', right: '0px', fits: false });
    expect(box('image', 'left')).toEqual({
      left: '0px',
      right: 'auto',
      fits: false,
    });
    expect(box('image', 'center')).toEqual({
      left: 'auto',
      right: 'auto',
      fits: false,
    });
  });
});

it('is shown to readers of a page', () => {
  const { container } = render(
    <>
      {[
        text('a', { textAlign: 'center' }),
        text('b', { textAlign: 'right' }, 'heading2'),
        text('c'),
      ].map((node) => (
        <NodeRenderer key={node.attrs!.id} node={node} keyPrefix="page" />
      ))}
    </>
  );
  expect(container.querySelector('p')!.dataset.textAlign).toBe('center');
  expect(container.querySelector('h2')!.dataset.textAlign).toBe('right');
  expect(screen.getByText('c').closest('p')!.dataset.textAlign).toBeUndefined();
});
