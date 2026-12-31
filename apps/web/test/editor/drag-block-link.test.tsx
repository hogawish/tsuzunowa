import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { Editor, type JSONContent } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { UndoRedo } from '@tiptap/extensions';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import type { AnchorHTMLAttributes, ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const names: Record<string, string> = {
  'page-a': 'Plans',
  'page-b': 'Notes',
  folder: 'Archive',
  database: 'Tasks',
};
const typeOf = (id: string) => (id.startsWith('page') ? 'page' : id);

vi.mock(import('@tanstack/react-db'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveQuery: ((_: unknown, [, id]: [string, string]) => ({
    isLoading: false,
    data: {
      id,
      type: typeOf(id),
      name: names[id],
      subtype: 'other',
      mimeType: 'text/plain',
    },
  })) as never,
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'user1', collections: { nodes: {} } }),
}));
vi.mock('@colanode/ui/contexts/node', () => ({
  useNode: () => ({
    node: { id: 'database', type: 'database', name: names.database },
    role: 'admin',
  }),
}));
vi.mock('@colanode/ui/components/nodes/node-provider', () => ({
  NodeProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    params,
    to: _to,
    from: _from,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    params: Record<string, string>;
    to: string;
    from: string;
  }) => (
    <a {...props} href={`https://example.com/${Object.values(params)[0]}`} />
  ),
}));

const info = vi.hoisted(() => vi.fn());
vi.mock(import('sonner'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, toast: Object.assign(info, actual.toast, { info }) };
});

import { startBlockDrag } from '@colanode/ui/editor/drag-block';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import { BulletListNode } from '@colanode/ui/editor/extensions/bullet-list';
import {
  ColumnListNode,
  ColumnNode,
} from '@colanode/ui/editor/extensions/columns';
import { DatabaseNode } from '@colanode/ui/editor/extensions/database';
import { DividerNode } from '@colanode/ui/editor/extensions/divider';
import { FileNode } from '@colanode/ui/editor/extensions/file';
import { FolderNode } from '@colanode/ui/editor/extensions/folder';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { LinkMark } from '@colanode/ui/editor/extensions/link';
import { ListItemNode } from '@colanode/ui/editor/extensions/list-item';
import { PageNode } from '@colanode/ui/editor/extensions/page';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';

const text = (id: string, attrs = {}): JSONContent => ({
  type: 'paragraph',
  attrs: { id, ...attrs },
  content: [{ type: 'text', text: id }],
});
const block = (id: string, type = typeOf(id)): JSONContent => ({
  type,
  attrs: { id },
});
const columns = (...contents: JSONContent[][]): JSONContent => ({
  type: 'columnList',
  attrs: { id: 'columns' },
  content: contents.map((content, index) => ({
    type: 'column',
    attrs: { id: `column-${index}` },
    content,
  })),
});

// Every block as "id" or "id[children]", and the text of a paragraph.
const outline = (node: ProseMirrorNode): string =>
  node.children
    .map((child) =>
      child.isTextblock
        ? child.textContent || '(blank)'
        : child.isLeaf
          ? child.attrs.id
          : `[${outline(child)}]`
    )
    .join(' ');

let close: (() => void) | undefined;
afterEach(() => close?.());

const open = async (content: JSONContent[], editable = true) => {
  const editor = new Editor({
    editable,
    extensions: [
      TiptapDocument,
      TiptapText,
      ParagraphNode,
      LinkMark,
      PageNode,
      FolderNode,
      DatabaseNode,
      FileNode,
      DividerNode,
      ColumnListNode,
      ColumnNode,
      BulletListNode,
      ListItemNode,
      BlockIndentExtension,
      IdExtension,
      UndoRedo.configure({ newGroupDelay: 0 }),
    ],
    content: { type: 'doc', content },
  });
  const view = render(<EditorContent editor={editor} />);
  close = () => {
    view.unmount();
    act(() => editor.destroy());
    close = undefined;
  };
  await waitFor(() => expect(view.container.querySelector('a')).not.toBeNull());

  const positionOf = (id: string) => {
    let at = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.attrs.id === id) at = pos;
    });
    return at;
  };
  // What the browser puts on the drag of a link before the page can act on it.
  const drag = (link: Element) => {
    const { href } = link.closest('a')!;
    const data = new Map([
      ['text/uri-list', href],
      ['text/plain', href],
      ['text/html', `<a href="${href}">${link.textContent}</a>`],
    ]);
    const dataTransfer = {
      files: [],
      types: [...data.keys()],
      effectAllowed: 'uninitialized',
      clearData: () => data.clear(),
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      setDragImage: vi.fn(),
    };
    const started = fireEvent.dragStart(link, { dataTransfer });
    return { started, data, dataTransfer };
  };
  /** Drag `link` and drop it right after the block with this ID. */
  const move = async (link: Element, afterId: string, keys = {}) => {
    const { dataTransfer } = drag(link);
    const at = positionOf(afterId);
    const end = at + editor.state.doc.nodeAt(at)!.nodeSize;
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({
      pos: end,
      inside: -1,
    });
    fireEvent(
      editor.view.dom,
      Object.assign(
        new MouseEvent('drop', { bubbles: true, cancelable: true, ...keys }),
        { dataTransfer }
      )
    );
    fireEvent.dragEnd(document.body);
    await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
  };
  const link = (id: string) =>
    view.container.querySelector(`a[href$="/${id}"]`)!;
  return { editor, drag, move, link, read: () => outline(editor.state.doc) };
};

describe('dragging a block while others write', () => {
  const item = (id: string): JSONContent => ({
    type: 'listItem',
    attrs: { id },
    content: [text(`${id}-text`)],
  });
  const list = (...items: string[]): JSONContent => ({
    type: 'bulletList',
    attrs: { id: 'list' },
    content: items.map(item),
  });
  const written = (id: string, words: string, attrs = {}): JSONContent => ({
    ...text(id, attrs),
    content: [{ type: 'text', text: words }],
  });

  /**
   * Drag the block with this ID, point below another one, let the page change,
   * and let go.
   */
  const dragTo = async (
    page: Awaited<ReturnType<typeof open>>,
    id: string,
    afterId: string,
    changed: JSONContent[],
    pointsAgain = false
  ) => {
    info.mockClear();
    const { view } = page.editor;
    const dataTransfer = {
      clearData: vi.fn(),
      setData: vi.fn(),
      setDragImage: vi.fn(),
      files: [],
      types: [],
    } as unknown as DataTransfer;
    const place = (wanted: string) => {
      let at = -1;
      view.state.doc.descendants((node, pos) => {
        if (node.attrs.id === wanted) at = pos;
      });
      return at;
    };
    const fire = (type: string) =>
      fireEvent(
        view.dom,
        Object.assign(
          new MouseEvent(type, { bubbles: true, cancelable: true }),
          { dataTransfer }
        )
      );
    act(() => {
      startBlockDrag(view, dataTransfer, place(id), { image: view.dom });
    });
    const coords = vi.spyOn(view, 'posAtCoords');
    const point = () => {
      const at = place(afterId);
      const pos = at + view.state.doc.nodeAt(at)!.nodeSize;
      coords.mockReturnValue({ pos, inside: -1 });
      fire('dragover');
    };
    point();
    act(() => {
      // How the page shows what others wrote.
      page.editor.commands.setContent(
        { type: 'doc', content: changed },
        { emitUpdate: false }
      );
    });
    if (pointsAgain) point();
    // The lines have shifted: another block is under the pointer now.
    else coords.mockReturnValue({ pos: 0, inside: -1 });
    fire('drop');
    await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
    expect(view.dragging).toBeNull();
    expect(() => view.state.doc.check()).not.toThrow();
    return page.read();
  };
  const start = [text('one'), text('two'), text('three'), block('page-a')];

  it.each([false, true])(
    'moves the block with what was written in it meanwhile (points again: %s)',
    async (pointsAgain) => {
      const page = await open(start);
      const read = await dragTo(
        page,
        'one',
        'three',
        [written('one', 'one more'), ...start.slice(1)],
        pointsAgain
      );
      expect(read).toBe('two three one more page-a');
      expect(info).not.toHaveBeenCalled();
      expect(page.editor.state.doc.child(2).attrs.id).toBe('one');
      // The next key press must not replace the block.
      expect(page.editor.state.selection.empty).toBe(true);
    }
  );

  it('puts it where it was aimed at when lines are added above', async () => {
    const page = await open(start);
    const read = await dragTo(page, 'page-a', 'one', [
      text('new'),
      written('one', 'one!'),
      text('other'),
      ...start.slice(1),
    ]);
    expect(read).toBe('new one! page-a other two three');
  });

  it('uses the block below when the one above is deleted', async () => {
    const page = await open(start);
    const read = await dragTo(page, 'page-a', 'one', start.slice(1));
    expect(read).toBe('page-a two three');
    expect(info).not.toHaveBeenCalled();
  });

  it('takes along what is nested under the block by now', async () => {
    const page = await open([
      text('one'),
      text('child', { indent: 1 }),
      ...start.slice(1),
    ]);
    const read = await dragTo(page, 'one', 'three', [
      text('one'),
      written('child', 'child!', { indent: 1 }),
      text('second', { indent: 1 }),
      ...start.slice(1),
    ]);
    expect(read).toBe('two three one child! second page-a');
    expect(page.editor.state.doc.child(4).attrs.indent).toBe(1);
  });

  it('moves an item within its list', async () => {
    const page = await open([list('a', 'b', 'c'), block('page-a')]);
    const read = await dragTo(page, 'a', 'b', [
      text('new'),
      list('a', 'b', 'c'),
      block('page-a'),
    ]);
    expect(read).toBe('new [[b-text] [a-text] [c-text]] page-a');
  });

  it.each<[string, string, string, JSONContent[]]>([
    ['the block was deleted', 'two', 'three', [start[0]!, ...start.slice(2)]],
    [
      'the block was moved',
      'one',
      'two',
      [start[1]!, start[2]!, start[3]!, start[0]!],
    ],
    [
      'the block went into a column',
      'one',
      'two',
      [columns([start[0]!], [text('side')]), ...start.slice(1)],
    ],
    ['the place was deleted', 'one', 'two', [start[0]!, start[3]!]],
    [
      'the place went into a column',
      'one',
      'page-a',
      [...start.slice(0, 3), columns([start[3]!], [text('side')])],
    ],
    [
      'the place went under the block',
      'one',
      'two',
      [
        start[0]!,
        text('two', { indent: 1 }),
        text('three', { indent: 1 }),
        start[3]!,
      ],
    ],
  ])('leaves everything as it is when %s', async (_, id, after, changed) => {
    const page = await open(start);
    await dragTo(page, id, after, changed);
    const shown = page.editor.getJSON();
    page.editor.commands.setContent(
      { type: 'doc', content: changed },
      { emitUpdate: false }
    );
    expect(shown).toEqual(page.editor.getJSON());
    expect(info).toHaveBeenCalledOnce();
  });

  it('says nothing when the block is put back where it was', async () => {
    const page = await open(start);
    const read = await dragTo(page, 'two', 'one', [
      written('one', 'one!'),
      ...start.slice(1),
    ]);
    expect(read).toBe('one! two three page-a');
    expect(info).not.toHaveBeenCalled();
  });
});

describe('dragging a block by its link', () => {
  it.each(['page-a', 'folder', 'database', 'file'])(
    'moves the block and adds no text: %s',
    async (id) => {
      const { editor, move, link, read } = await open([
        text('one'),
        text('two'),
        block(id),
      ]);
      await move(link(id).querySelector('div')!, 'one');
      expect(read()).toBe(`one ${id} two`);
      expect(editor.view.dragging).toBeNull();
      // The next key press must not replace the block.
      expect(editor.state.selection.$from.parent.attrs.id).toBe('one');
      expect(editor.state.selection.empty).toBe(true);
      editor.commands.undo();
      expect(read()).toBe(`one two ${id}`);
    }
  );

  it.each([
    ['without nested blocks', {}],
    ['with nested blocks', { indent: 1 }],
  ])('moves pages out of, into and between columns %s', async (_, nested) => {
    const layout = [
      text('one'),
      text('child', nested),
      columns([text('left'), block('page-a')], [block('page-b')]),
      text('end'),
    ];
    const start = 'one child [[left page-a] [page-b]] end';
    const { editor, move, link, read } = await open(layout);
    expect(read()).toBe(start);

    // The last block leaves its column: a blank line keeps the column valid.
    await move(link('page-b'), 'end');
    expect(read()).toBe('one child [[left page-a] [(blank)]] end page-b');
    expect(() => editor.state.doc.check()).not.toThrow();
    editor.commands.undo();
    expect(read()).toBe(start);

    await move(link('page-a'), 'page-b');
    expect(read()).toBe('one child [[left] [page-b page-a]] end');
    editor.commands.undo();
    expect(read()).toBe(start);

    await move(link('page-b'), 'left');
    expect(read()).toBe('one child [[left page-b page-a] [(blank)]] end');
    expect(() => editor.state.doc.check()).not.toThrow();
  });

  it('takes the blocks nested under the page along', async () => {
    const { move, link, read } = await open([
      text('one'),
      block('page-a'),
      text('child', { indent: 1 }),
      text('end'),
    ]);
    await move(link('page-a'), 'end');
    expect(read()).toBe('one end page-a child');
  });

  it('does not cut a changed selection or resurrect a concurrently deleted page', async () => {
    const { editor, drag, link, read } = await open([
      text('one'),
      block('page-a'),
      text('two'),
    ]);
    const { dataTransfer } = drag(link('page-a'));
    act(() => {
      editor.view.dispatch(editor.state.tr.deleteSelection());
      editor.commands.setTextSelection({ from: 1, to: 4 });
    });
    const before = editor.getJSON();
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({
      pos: editor.state.doc.content.size,
      inside: -1,
    });
    fireEvent.drop(editor.view.dom, { dataTransfer });
    await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
    expect(read()).toBe('one two');
    expect(editor.getJSON()).toEqual(before);
  });
  it('keeps references in their editor even if another editor has the same ID', async () => {
    const { drag, link, read } = await open([block('page-a'), text('one')]);
    const other = new Editor({
      extensions: [
        TiptapDocument,
        TiptapText,
        ParagraphNode,
        PageNode,
        IdExtension,
      ],
      content: { type: 'doc', content: [block('page-a'), text('two')] },
    });
    document.body.append(other.view.dom);
    try {
      const before = other.getJSON();
      const { dataTransfer } = drag(link('page-a'));
      vi.spyOn(other.view, 'posAtCoords').mockReturnValue({
        pos: 0,
        inside: -1,
      });
      expect(fireEvent.drop(other.view.dom, { dataTransfer })).toBe(false);
      await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
      expect(other.getJSON()).toEqual(before);
      expect(read()).toBe('page-a one');
    } finally {
      other.destroy();
    }
  });
  it('releases the moved page after changing its indent before the next keystroke', async () => {
    const { editor, move, link, read } = await open([
      text('parent'),
      block('page-a'),
      text('other'),
      text('child', { indent: 1 }),
    ]);
    await move(link('page-a'), 'other');
    expect(read()).toBe('parent other page-a child');
    expect(editor.state.doc.child(2).attrs.indent).toBe(1);
    expect(editor.state.selection.empty).toBe(true);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('x'));
    });
    expect(read()).toContain('page-a');
  });
  it.each(['drop', 'cancel', 'other'])(
    'releases only the drag selection after remapping: %s',
    async (mode) => {
      const { editor, drag, link, read } = await open([
        text('one'),
        block('page-a'),
        block('page-b'),
      ]);
      const { dataTransfer } = drag(link('page-a'));
      vi.spyOn(editor.view, 'posAtCoords').mockReturnValue(null);
      act(() => {
        const tr = editor.state.tr.insertText('X', 1);
        const pos = tr.doc.firstChild!.nodeSize + (mode === 'other' ? 1 : 0);
        editor.view.dispatch(
          tr.setSelection(NodeSelection.create(tr.doc, pos))
        );
      });
      if (mode === 'drop') fireEvent.drop(editor.view.dom, { dataTransfer });
      else fireEvent.dragEnd(document.body);
      await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
      if (mode === 'other') {
        expect((editor.state.selection as NodeSelection).node.attrs.id).toBe(
          'page-b'
        );
        return;
      }
      expect(editor.state.selection.empty).toBe(true);
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText('y'));
      });
      expect(read()).toContain('page-a page-b');
    }
  );
  it('releases the newly assigned block ID after a copy drop', async () => {
    const { editor, move, link } = await open([
      text('shown', {
        externalRef: {
          version: 1,
          provider: 'direct-image',
          sourceUrl: 'https://example.com/picture',
        },
      }),
      text('one'),
      text('two'),
    ]);
    await move(link('picture'), 'one', { ctrlKey: true, altKey: true });
    expect(editor.state.doc.childCount).toBe(4);
    expect(editor.state.doc.child(2).attrs.id).not.toBe('shown');
    expect(editor.state.selection.empty).toBe(true);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('y'));
    });
    expect(editor.state.doc.childCount).toBe(4);
  });
  it('clears the copied divider selection even after ID reassignment', async () => {
    const { editor } = await open([
      block('rule', 'horizontalRule'),
      text('one'),
      text('two'),
      block('page-a'),
    ]);
    const view = editor.view;
    const dataTransfer = {
      clearData: vi.fn(),
      setData: vi.fn(),
      setDragImage: vi.fn(),
      files: [],
      types: [],
    } as unknown as DataTransfer;
    act(() => {
      startBlockDrag(view, dataTransfer, 0, { image: view.dom });
    });
    vi.spyOn(view, 'posAtCoords').mockReturnValue({
      pos: 1 + editor.state.doc.child(1).nodeSize,
      inside: -1,
    });
    fireEvent(
      view.dom,
      Object.assign(
        new MouseEvent('drop', {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          altKey: true,
        }),
        { dataTransfer }
      )
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
    expect(editor.state.doc.child(2).type.name).toBe('horizontalRule');
    expect(editor.state.doc.child(2).attrs.id).not.toBe('rule');
    expect(editor.state.selection.empty).toBe(true);
  });
  it.each([false, true])(
    'clears a copied parent and child range unless the user selected other text (%s)',
    async (userSelection) => {
      const { editor, drag, link } = await open([
        text('one'),
        text('parent', {
          externalRef: {
            version: 1,
            provider: 'direct-image',
            sourceUrl: 'https://example.com/picture',
          },
        }),
        text('child', { indent: 1 }),
        text('end'),
      ]);
      const { dataTransfer } = drag(link('picture'));
      const view = editor.view;
      vi.spyOn(view, 'posAtCoords').mockReturnValue({
        pos: view.state.doc.content.size,
        inside: -1,
      });
      fireEvent(
        view.dom,
        Object.assign(
          new MouseEvent('drop', {
            bubbles: true,
            cancelable: true,
            ctrlKey: true,
            altKey: true,
          }),
          { dataTransfer }
        )
      );
      if (userSelection) editor.commands.setTextSelection({ from: 1, to: 3 });
      await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
      expect(view.state.selection.empty).toBe(!userSelection);
      if (userSelection) expect(view.state.selection.from).toBe(1);
      act(() => {
        view.dispatch(view.state.tr.insertText('x'));
      });
      expect(view.state.doc.childCount).toBe(6);
      expect(view.state.doc.child(4).textContent).toBe('parent');
      expect(view.state.doc.child(5).textContent).toBe('child');
    }
  );
  it('moves the page and not text that was selected before', async () => {
    const { editor, move, link, read } = await open([
      text('one'),
      block('page-a'),
      text('two'),
    ]);
    editor.commands.setTextSelection({ from: 1, to: 4 });
    await move(link('page-a'), 'two');
    expect(read()).toBe('one two page-a');
  });

  it('moves the paragraph by the source link of its preview', async () => {
    const reference = {
      version: 1,
      provider: 'direct-image',
      sourceUrl: 'https://example.com/picture',
    };
    const { move, link, read } = await open([
      text('one'),
      text('two'),
      text('shown', { externalRef: reference }),
    ]);
    await move(link('picture'), 'one');
    expect(read()).toBe('one shown two');
  });

  it('leaves nothing behind when the drag is cancelled', async () => {
    const { editor, drag, link, read } = await open([
      text('one'),
      block('page-a'),
    ]);
    drag(link('page-a'));
    expect(editor.view.dragging).not.toBeNull();
    fireEvent.dragEnd(link('page-a'));
    await act(() => new Promise((resolve) => setTimeout(resolve, 1)));
    expect(editor.view.dragging).toBeNull();
    expect(editor.state.selection.empty).toBe(true);
    expect(read()).toBe('one page-a');
  });

  it('is never a copy, which would show the same page twice', async () => {
    const { drag, move, link, read } = await open([
      text('one'),
      text('two'),
      block('page-a'),
    ]);
    await move(link('page-a'), 'one', { ctrlKey: true });
    expect(read()).toBe('one page-a two');
    expect(drag(link('page-a')).dataTransfer.effectAllowed).toBe('move');
  });

  it('stays an ordinary link for people who can only read', async () => {
    const { editor, drag, link, read } = await open(
      [text('one'), block('page-a')],
      false
    );
    const { started, data } = drag(link('page-a'));
    expect(started).toBe(true);
    expect(data.get('text/uri-list')).toBe('https://example.com/page-a');
    expect(editor.view.dragging).toBeNull();
    fireEvent.drop(editor.view.dom, {
      dataTransfer: { types: [], files: [], getData: () => 'x' },
    });
    expect(read()).toBe('one page-a');
  });

  it('leaves the drag of a link inside text alone', async () => {
    const { drag, link } = await open([
      {
        type: 'paragraph',
        attrs: { id: 'one' },
        content: [
          {
            type: 'text',
            text: 'site',
            marks: [
              { type: 'link', attrs: { href: 'https://example.com/site' } },
            ],
          },
        ],
      },
      block('page-a'),
    ]);
    expect(drag(link('site')).dataTransfer.setDragImage).not.toHaveBeenCalled();
  });
});
