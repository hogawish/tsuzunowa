import { fireEvent, render, screen } from '@testing-library/react';
import { Editor, JSONContent, Node } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { RichTextContent, richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { TrailingNode } from '@colanode/ui/editor/extensions/trailing-node';
import { ActionMenu } from '@colanode/ui/editor/menus/action-menu';
import { isInColumns, mergeColumns } from '@colanode/ui/lib/merge-columns';

vi.mock('@colanode/ui/hooks/use-copy-block-link', () => ({
  useCopyBlockLink: () => vi.fn(),
}));

// The attributes of the real blocks, without the views that read a workspace.
const reference = (name: string, attributes: string[]) =>
  Node.create({
    name,
    group: 'block',
    atom: true,
    addAttributes: () =>
      Object.fromEntries(
        ['id', ...attributes].map((key) => [key, { default: null }])
      ),
    renderHTML: () => ['div', { 'data-reference': name }],
  });

const editors: Editor[] = [];
const create = (content: JSONContent[]) => {
  const editor = new Editor({
    extensions: [
      TiptapDocument,
      TiptapText,
      ParagraphNode,
      ToggleNode,
      ColumnListNode,
      ColumnNode,
      BlockIndentExtension,
      TrailingNode,
      IdExtension,
      reference('page', []),
      reference('database', ['inline', 'sourceDatabaseId', 'sourceViewId']),
    ],
    content: { type: 'doc', content },
  });
  editors.push(editor);
  return editor;
};
const text = (id: string, value = id): JSONContent => ({
  type: 'paragraph',
  attrs: { id },
  content: value ? [{ type: 'text', text: value }] : undefined,
});
const columns = (id: string, ...contents: JSONContent[][]): JSONContent => ({
  type: 'columnList',
  attrs: { id },
  content: contents.map((content, index) => ({
    type: 'column',
    attrs: { id: `${id}-${index}` },
    content,
  })),
});
const outline = (editor: Editor) =>
  editor.state.doc.children.map((node) => node.attrs.id);

afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
});

describe('merging columns', () => {
  it('keeps nested paragraph IDs and depth when a nested layout is merged', () => {
    const layout = columns(
      'layout',
      [text('a'), text('a-child')],
      [text('blank', ''), text('b')]
    );
    layout.attrs = { ...layout.attrs, indent: 1 };
    layout.content![0]!.content![1]!.attrs = { id: 'a-child', indent: 1 };
    layout.content![1]!.content![0]!.attrs = {
      id: 'blank',
      externalRef: { type: 'link', url: 'https://example.com' },
    };
    const editor = create([text('parent'), layout, text('after')]);
    expect(mergeColumns(editor, 'a')).toBe(true);
    expect(outline(editor)).toEqual([
      'parent',
      'a',
      'a-child',
      'blank',
      'b',
      'after',
    ]);
    expect(editor.state.doc.child(2).attrs.indent).toBeGreaterThan(
      editor.state.doc.child(1).attrs.indent
    );
    expect(editor.state.doc.child(3).attrs.id).toBe('blank');
    expect(editor.state.doc.child(3).attrs.externalRef).toEqual({
      type: 'link',
      url: 'https://example.com',
    });
  });
  it('stacks every column in reading order and keeps references and IDs', () => {
    const table = {
      type: 'database',
      attrs: {
        id: 'table',
        inline: true,
        sourceDatabaseId: 'source',
        sourceViewId: 'view',
      },
    };
    const editor = create([
      text('before'),
      columns(
        'layout',
        [text('a'), table],
        [{ type: 'page', attrs: { id: 'child-page' } }],
        [text('c')]
      ),
      text('after'),
    ]);

    // The handle points at the table, not at the layout.
    expect(mergeColumns(editor, 'table')).toBe(true);
    expect(outline(editor)).toEqual([
      'before',
      'a',
      'table',
      'child-page',
      'c',
      'after',
    ]);
    expect(editor.state.doc.child(2).attrs).toMatchObject(table.attrs);
  });

  it('preserves blank blocks and their attributes even in empty columns', () => {
    const preview = text('blank', '');
    preview.attrs = {
      ...preview.attrs,
      externalRef: { url: 'https://example.com', type: 'link' },
      blockBackground: 'yellow',
    };
    const editor = create([
      columns(
        'layout',
        [text('a')],
        [preview],
        [text('b1'), text('gap', ''), text('b2')]
      ),
      text('after'),
    ]);
    // Reached from the empty column itself. A blank line somebody left
    // between two blocks is theirs and stays.
    expect(mergeColumns(editor, 'blank')).toBe(true);
    expect(outline(editor)).toEqual(['a', 'blank', 'b1', 'gap', 'b2', 'after']);
    expect(editor.state.doc.child(1).attrs).toMatchObject(preview.attrs);
  });

  it('preserves each blank block ID when every column is empty', () => {
    const editor = create([
      columns('layout', [text('one', '')], [text('two', '')]),
      text('after'),
    ]);
    expect(mergeColumns(editor, 'two')).toBe(true);
    expect(outline(editor)).toEqual(['one', 'two', 'after']);
  });

  it('finds the layout from a nested block and merges only the innermost one', () => {
    const editor = create([
      columns(
        'outer',
        [
          {
            type: 'toggle',
            attrs: { id: 'toggle' },
            content: [
              text('summary'),
              columns('inner', [text('left')], [text('right')]),
            ],
          },
        ],
        [text('side')]
      ),
      text('after'),
    ]);
    expect(mergeColumns(editor, 'right')).toBe(true);
    expect(outline(editor)).toEqual(['outer', 'after']);
    const toggle = editor.state.doc.firstChild!.firstChild!.firstChild!;
    expect(toggle.children.map((node) => node.attrs.id)).toEqual([
      'summary',
      'left',
      'right',
    ]);
    expect(mergeColumns(editor, 'right')).toBe(true);
    expect(outline(editor)).toEqual(['toggle', 'side', 'after']);
  });

  it('leaves a caret in text, so that typing cannot replace a block', () => {
    const editor = create([
      columns(
        'layout',
        [{ type: 'database', attrs: { id: 'table' } }],
        [text('blank', '')]
      ),
      text('after'),
    ]);
    expect(mergeColumns(editor, 'table')).toBe(true);
    expect(editor.state.selection.$from.parent.attrs.id).toBe('blank');
    editor.view.dispatch(editor.state.tr.insertText('x'));
    expect(outline(editor)).toEqual(['table', 'blank', 'after']);
  });

  it('does nothing outside columns or without editing access', () => {
    const editor = create([
      columns('layout', [text('a')], [text('b')]),
      text('after'),
    ]);
    const before = editor.getJSON();
    expect(isInColumns(editor, 'after')).toBe(false);
    expect(mergeColumns(editor, 'after')).toBe(false);
    editor.setEditable(false);
    expect(mergeColumns(editor, 'a')).toBe(false);
    expect(editor.getJSON()).toEqual(before);
  });

  it('is saved in order and comes back with a single undo', () => {
    const editor = create([
      text('before'),
      columns(
        'layout',
        [text('a'), text('b')],
        [text('c')],
        [text('blank', '')]
      ),
      text('after'),
    ]);
    const save = (ydoc: YDoc) => {
      const blocks = ydoc.getObject<RichTextContent>()?.blocks ?? {};
      ydoc.update(richTextContentSchema, {
        type: 'rich_text',
        blocks: mapContentsToBlocks(
          'page',
          editor.getJSON().content!,
          new Map(Object.entries(blocks).map(([id, b]) => [id, b.index]))
        ),
      });
    };
    const open = (ydoc: YDoc) =>
      create(buildEditorContent('page', ydoc.getObject()).content!);
    const written = new YDoc();
    save(written);
    // Opened again later, so the merge is the only change there is to undo.
    const ydoc = new YDoc(written.getEncodedState());
    const original = open(ydoc).getJSON();

    mergeColumns(editor, 'a');
    save(ydoc);
    expect(outline(open(ydoc))).toEqual([
      'before',
      'a',
      'b',
      'c',
      'blank',
      'after',
    ]);

    expect(ydoc.undo()).not.toBeNull();
    expect(open(ydoc).getJSON()).toEqual(original);
  });
});

describe('the block menu', () => {
  const openMenu = (editor: Editor, id: string) => {
    let pos = -1;
    editor.state.doc.descendants((node, at) => {
      if (node.attrs.id === id) pos = at;
    });
    const rect = new DOMRect(0, 0, 500, 500);
    vi.spyOn(editor.view.dom, 'getBoundingClientRect').mockReturnValue(rect);
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({
      pos: pos + 1,
      inside: pos,
    });
    document.body.append(editor.view.dom);
    render(<ActionMenu editor={editor} documentId="page" />);
    fireEvent.mouseMove(editor.view.dom, { clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole('button', { name: 'Block actions' }));
  };

  it('merges the columns around the block it was opened on', () => {
    const editor = create([
      columns('layout', [text('a')], [text('blank', '')]),
      text('after'),
    ]);
    openMenu(editor, 'a');
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'Merge into one column' })
    );
    expect(outline(editor)).toEqual(['a', 'blank', 'after']);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not offer it for a block outside columns', () => {
    const editor = create([
      columns('layout', [text('a')], [text('b')]),
      text('after'),
    ]);
    openMenu(editor, 'after');
    expect(screen.getByRole('menuitem', { name: 'Copy block' })).toBeVisible();
    expect(
      screen.queryByRole('menuitem', { name: 'Merge into one column' })
    ).toBeNull();
  });
});
