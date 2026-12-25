import { act, fireEvent, render, screen } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { UndoRedo } from '@tiptap/extensions';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildEditorContent, mapContentsToBlocks } from '@colanode/client/lib';
import { resolveColumnWidths, richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  COLUMNS_RESIZED,
  ColumnResizeExtension,
} from '@colanode/ui/editor/extensions/column-resize';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { ActionMenu } from '@colanode/ui/editor/menus/action-menu';
import { DocumentRenderer } from '@colanode/ui/editor/renderers/document';
import { columnTracks } from '@colanode/ui/lib/column-widths';
import { mergeColumns } from '@colanode/ui/lib/merge-columns';

vi.mock('@colanode/ui/hooks/use-copy-block-link', () => ({
  useCopyBlockLink: () => vi.fn(),
}));

const GAP = 16;
const text = (id: string): JSONContent => ({
  type: 'paragraph',
  attrs: { id },
  content: [{ type: 'text', text: id }],
});
const columns = (
  id: string,
  widths: unknown[],
  inside: Record<number, JSONContent> = {}
): JSONContent => ({
  type: 'columnList',
  attrs: { id },
  content: widths.map((width, index) => ({
    type: 'column',
    attrs: { id: `${id}-${index}`, ...(width !== undefined && { width }) },
    content: [text(`${id}-text-${index}`), inside[index]].filter(
      (block) => block !== undefined
    ),
  })),
});

const box = (left: number, width: number, height = 100) =>
  DOMRect.fromRect({ x: left, y: 0, width, height });
let stacked = false;
/** What the browser would lay out: the tracks in effect, in a row of 832px. */
const layout = (element: Element): DOMRect => {
  if (!element.closest('.ProseMirror')) return box(0, 0, 0);
  if (element.matches('[data-type="column"]')) {
    const grid = element.parentElement!;
    const row = layout(grid);
    const all = Array.from(grid.children);
    const index = all.indexOf(element);
    if (stacked) return box(row.left, row.width);
    const tracks = (
      grid.parentElement!.style.getPropertyValue('--column-tracks') || ''
    ).match(/[\d.]+(?=fr)/g);
    const shares = all.map((_, position) => Number(tracks?.[position] ?? 1));
    const total = shares.reduce((sum, share) => sum + share, 0);
    const space = row.width - GAP * (all.length - 1);
    const before = shares
      .slice(0, index)
      .reduce((sum, share) => sum + share, 0);
    return box(
      row.left + (before / total) * space + GAP * index,
      (shares[index]! / total) * space
    );
  }
  const parent = element.parentElement?.closest('[data-type="column"]');
  return parent ? layout(parent) : box(100, 832);
};

const editors: Editor[] = [];
const extensions = [
  TiptapDocument,
  TiptapText,
  ParagraphNode,
  ColumnListNode,
  ColumnNode,
  IdExtension,
];
const create = (
  content: JSONContent[] | string,
  options: { editable?: boolean; resize?: boolean } = {}
) => {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    extensions: [
      ...extensions,
      UndoRedo,
      ...(options.resize === false ? [] : [ColumnResizeExtension]),
    ],
    editable: options.editable ?? true,
    content: typeof content === 'string' ? content : { type: 'doc', content },
  });
  editors.push(editor);
  return editor;
};
const listOf = (editor: Editor, id = 'list') => {
  let found: JSONContent | undefined;
  editor.state.doc.descendants((node) => {
    if (node.attrs.id === id) found = node.toJSON();
  });
  return found!;
};
const widthsOf = (editor: Editor, id = 'list') =>
  listOf(editor, id).content!.map((column) => column.attrs!.width);
const gridOf = (editor: Editor, id = 'list') =>
  editor.view.dom.querySelector<HTMLElement>(
    `[data-id="${id}"] > [data-column-grid]`
  )!;
const shown = (editor: Editor, id = 'list') =>
  Array.from(gridOf(editor, id).children, (column) =>
    Math.round(layout(column).width)
  );
const boundary = (editor: Editor, index: number, id = 'list') =>
  layout(gridOf(editor, id).children[index]!).right + GAP / 2;

const press = (editor: Editor, index: number, id = 'list') => {
  const x = boundary(editor, index, id);
  const grid = gridOf(editor, id);
  fireEvent.mouseMove(grid, { clientX: x, clientY: 50 });
  fireEvent.mouseDown(grid, { clientX: x, clientY: 50, button: 0, buttons: 1 });
  return x;
};
const move = (x: number) =>
  fireEvent.mouseMove(document.body, { clientX: x, clientY: 50, buttons: 1 });
const drag = (editor: Editor, index: number, by: number, id = 'list') => {
  const x = press(editor, index, id);
  move(x + by / 2);
  move(x + by);
  fireEvent.mouseUp(document.body, { clientX: x + by, clientY: 50 });
};

beforeEach(() => {
  stacked = false;
  // jsdom lays nothing out, which the editor asks about after a click.
  document.elementFromPoint = () => null;
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => box(0, 0, 0);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: Element) {
      return layout(this);
    }
  );
});
afterEach(() => {
  editors.splice(0).forEach((editor) => editor.destroy());
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('the widths of columns', () => {
  it.each([
    [[], null],
    [[undefined, null], null],
    [[1, 1, 1], null],
    [[7, 7], null],
    [['wide', -1, 0, Number.NaN, Infinity], null],
    [
      [0.5, 1.5],
      [0.5, 1.5],
    ],
    [
      [25, 75],
      [0.5, 1.5],
    ],
    // What is left after a column went, or one that was added without a width.
    [
      [0.5, 1],
      [0.6667, 1.3333],
    ],
    [
      [0.5, 1.5, null],
      [0.5, 1.5, 1],
    ],
    [
      ['2', 0.5, 1.5],
      [1, 0.5, 1.5],
    ],
  ])('%j are shown as %j', (stored, result) => {
    expect(resolveColumnWidths(stored)).toEqual(result);
  });

  it('never ask for a column that cannot be seen', () => {
    expect(columnTracks([1e-300, 1e300])).toBe(
      'minmax(min(64px, 25%), 0.01fr) minmax(min(64px, 25%), 2fr)'
    );
  });

  it('are equal on pages that were saved before', () => {
    const editor = create([columns('list', [undefined, undefined])]);
    expect(gridOf(editor).parentElement!.getAttribute('style')).toBeNull();
    const blocks = mapContentsToBlocks(
      'page',
      editor.getJSON().content!,
      new Map()
    );
    // Saving such a page does not write to its columns.
    expect(blocks['list-0']!.attrs).not.toHaveProperty('width');
  });

  it('are read from what was saved, by readers and on shared pages', () => {
    const content = [columns('list', [0.5, 1.5])];
    const saved = new YDoc();
    saved.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: mapContentsToBlocks('page', content, new Map()),
    });
    const restored = buildEditorContent(
      'page',
      richTextContentSchema.parse(new YDoc(saved.getEncodedState()).getObject())
    );
    const reader = create(restored.content!, { editable: false });
    const tracks = columnTracks([0.5, 1.5])!;
    expect(
      gridOf(reader).parentElement!.style.getPropertyValue('--column-tracks')
    ).toBe(tracks);
    expect(
      renderToStaticMarkup(
        <DocumentRenderer node={restored} keyPrefix="page" />
      )
    ).toContain(`--column-tracks:${tracks}`);
  });

  it('come along when the layout is copied and pasted', () => {
    const editor = create([columns('list', [0.5, 1.5])]);
    const pasted = create(editor.getHTML());
    expect(widthsOf(pasted)).toEqual([0.5, 1.5]);
    const broken = editor.getHTML().replace('width="0.5"', 'width="wide"');
    expect(widthsOf(create(broken))).toEqual([null, 1.5]);
  });

  it('stay with their columns when these are moved, removed or added', () => {
    const editor = create([columns('list', [0.4, 0.8, 1.8])]);
    const change = (reorder: (list: JSONContent[]) => JSONContent[]) => {
      const list = listOf(editor);
      editor.commands.setContent({
        type: 'doc',
        content: [{ ...list, content: reorder(list.content!) }],
      });
    };
    change((list) => [list[2]!, list[0]!, list[1]!]);
    expect(shown(editor)).toEqual([480, 107, 213]);
    change((list) => list.slice(1));
    // The two that are left keep their proportion and fill the row.
    expect(shown(editor)).toEqual([272, 544]);
    change((list) => [
      ...list,
      { type: 'column', content: [{ type: 'paragraph' }] },
    ]);
    expect(shown(editor)).toEqual([178, 356, 267]);
  });

  it('leave a layout inside alone when the one around it is merged', () => {
    const editor = create([
      columns('list', [0.5, 1.5], { 1: columns('inner', [1.2, 0.8]) }),
    ]);
    expect(mergeColumns(editor, 'list-text-0')).toBe(true);
    expect(widthsOf(editor, 'inner')).toEqual([1.2, 0.8]);
  });
});

describe('dragging the boundary between two columns', () => {
  it('changes these two, saves once and is undone at once', () => {
    const editor = create([columns('list', [null, null, null])]);
    editor.commands.insertContentAt(editor.state.doc.content.size, text('x'));
    const saves = vi.fn();
    editor.on('update', ({ transaction }) =>
      saves(transaction.getMeta(COLUMNS_RESIZED))
    );
    expect(shown(editor)).toEqual([267, 267, 267]);

    const x = press(editor, 0);
    move(x + 40);
    move(x + 100);
    expect(shown(editor)).toEqual([367, 167, 267]);
    expect(saves).not.toHaveBeenCalled();
    expect(widthsOf(editor)).toEqual([null, null, null]);

    fireEvent.mouseUp(document.body);
    expect(saves).toHaveBeenCalledExactlyOnceWith(true);
    expect(widthsOf(editor)).toEqual([1.375, 0.625, 1]);
    expect(shown(editor)).toEqual([367, 167, 267]);
    expect(document.documentElement).not.toHaveAttribute(
      'data-column-resizing'
    );
    move(x);
    expect(shown(editor)).toEqual([367, 167, 267]);

    drag(editor, 1, -20);
    expect(shown(editor)).toEqual([367, 147, 287]);
    editor.commands.undo();
    expect(shown(editor)).toEqual([367, 167, 267]);
    editor.commands.undo();
    expect(widthsOf(editor)).toEqual([null, null, null]);
    expect(editor.getText()).toContain('x');
  });

  it('does not draw the columns and what is in them again', () => {
    const editor = create([columns('list', [null, null])]);
    const drawn = [...editor.view.dom.querySelectorAll('div, p')];
    drag(editor, 0, 100);
    expect(widthsOf(editor)).not.toEqual([null, null]);
    editor.commands.undo();
    expect(widthsOf(editor)).toEqual([null, null]);
    expect([...editor.view.dom.querySelectorAll('div, p')]).toEqual(drawn);
    drawn.forEach((element) => expect(element.isConnected).toBe(true));
  });

  it('is saved and undone in the shared document', () => {
    const editor = create([columns('list', [null, null])]);
    const saved = new YDoc();
    const save = () =>
      saved.update(richTextContentSchema, {
        type: 'rich_text',
        blocks: mapContentsToBlocks(
          'page',
          editor.getJSON().content!,
          new Map([
            ['list', 'a0'],
            ['list-0', 'a0'],
            ['list-1', 'a1'],
            ['list-text-0', 'a0'],
            ['list-text-1', 'a0'],
          ])
        ),
      });
    save();
    const before = saved.getObject();
    saved.closeUndoStep();
    drag(editor, 0, 102);
    save();
    expect(richTextContentSchema.parse(saved.getObject()).blocks).toMatchObject(
      {
        'list-0': { attrs: { width: 1.25 } },
        'list-1': { attrs: { width: 0.75 } },
      }
    );
    saved.undo();
    expect(saved.getObject()).toEqual(before);
  });

  it('leaves both columns wide enough to read', () => {
    const editor = create([columns('list', [null, null])]);
    drag(editor, 0, 5000);
    expect(shown(editor)).toEqual([752, 64]);
    drag(editor, 0, -5000);
    expect(shown(editor)).toEqual([64, 752]);
  });

  it('works in a layout inside another one', () => {
    const editor = create([
      columns('list', [null, null], { 0: columns('inner', [null, null]) }),
    ]);
    drag(editor, 0, 50, 'inner');
    expect(shown(editor, 'inner')).toEqual([246, 146]);
    expect(widthsOf(editor)).toEqual([null, null]);
  });

  it('is given up with Escape', () => {
    const editor = create([columns('list', [0.5, 1.5])]);
    const closed = vi.fn();
    document.body.addEventListener('keydown', closed);
    move(press(editor, 0) + 200);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.mouseUp(document.body);
    document.body.removeEventListener('keydown', closed);
    expect(widthsOf(editor)).toEqual([0.5, 1.5]);
    expect(shown(editor)).toEqual([204, 612]);
    expect(closed).not.toHaveBeenCalled();
  });

  it('changes nothing if someone else changed the columns meanwhile', () => {
    const editor = create([columns('list', [null, null, null])]);
    move(press(editor, 0) + 100);
    const list = listOf(editor);
    editor.commands.setContent(
      {
        type: 'doc',
        content: [{ ...list, content: list.content!.slice(1) }],
      },
      { emitUpdate: false }
    );
    fireEvent.mouseUp(document.body);
    expect(widthsOf(editor)).toEqual([null, null]);
  });

  it('makes all columns equal again with a double click', () => {
    const editor = create([columns('list', [0.4, 0.8, 1.8])]);
    fireEvent.dblClick(gridOf(editor), { clientX: boundary(editor, 1) });
    expect(widthsOf(editor)).toEqual([null, null, null]);
    editor.commands.undo();
    expect(widthsOf(editor)).toEqual([0.4, 0.8, 1.8]);
  });

  it('does nothing on a click, beside the boundary or in the text', () => {
    const editor = create([columns('list', [null, null])]);
    const update = vi.fn();
    editor.on('update', update);
    drag(editor, 0, 2);
    const grid = gridOf(editor);
    const x = boundary(editor, 0) + 7;
    fireEvent.mouseMove(grid, { clientX: x });
    expect(grid.querySelector('[data-column-edge]')).toBeNull();
    const words = grid.querySelector('p')!;
    fireEvent.mouseMove(words, { clientX: boundary(editor, 0) });
    expect(grid.querySelector('[data-column-edge]')).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('shows where the boundary can be dragged, and only there', () => {
    const editor = create([columns('list', [null, null])]);
    const grid = gridOf(editor);
    expect(grid.querySelector('[data-column-edge]')).toBeNull();
    // From the moment the mouse leaves the column on the left.
    for (const before of [GAP / 2, 0]) {
      fireEvent.mouseMove(grid, { clientX: boundary(editor, 0) - before });
      expect(grid.children[1]).toHaveAttribute('data-column-edge');
    }
    fireEvent.mouseLeave(editor.view.dom);
    expect(grid.querySelector('[data-column-edge]')).toBeNull();
  });

  it.each([
    ['while only reading', { editable: false }, false],
    ['on a shared page', { resize: false }, false],
    ['when the columns are under one another', {}, true],
  ])('is not possible %s', (_, options, isStacked) => {
    const editor = create([columns('list', [0.5, 1.5])], options);
    stacked = isStacked;
    drag(editor, 0, 100);
    fireEvent.dblClick(gridOf(editor), { clientX: boundary(editor, 0) });
    expect(widthsOf(editor)).toEqual([0.5, 1.5]);
    expect(gridOf(editor).querySelector('[data-column-edge]')).toBeNull();
  });

  it('gives way to the handle of a block, and the other way round', () => {
    const editor = create([columns('list', [null, null])]);
    render(<ActionMenu editor={editor} documentId="page" />);
    const grid = gridOf(editor);
    const handle = () =>
      screen.queryByRole('button', { name: 'Block actions' });
    act(
      () =>
        void fireEvent.mouseMove(grid, {
          clientX: boundary(editor, 0) + 7,
          clientY: 50,
        })
    );
    expect(handle()).toBeInTheDocument();
    act(
      () =>
        void fireEvent.mouseMove(grid, {
          clientX: boundary(editor, 0),
          clientY: 90,
        })
    );
    expect(handle()).not.toBeInTheDocument();
  });
});
