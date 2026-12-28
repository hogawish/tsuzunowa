import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { type JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { closed, nodes, info } = vi.hoisted(() => ({
  info: vi.fn(),
  closed: new Set<unknown>(),
  nodes: new Map<string, unknown>(),
}));
vi.mock(import('@tanstack/react-db'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveQuery: ((_: unknown, [, id]: [string, string]) => ({
    isLoading: false,
    data: nodes.get(id),
  })) as never,
}));
vi.mock(import('sonner'), async (importOriginal) => {
  const { toast, ...rest } = await importOriginal();
  return { ...rest, toast: Object.assign(toast, { info }) };
});
vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock('@colanode/ui/hooks/use-toggle-open', () => ({
  useToggleOpen: (id: unknown) => [!closed.has(id), vi.fn()],
}));

import { findNodePosById, mapContentsToBlocks } from '@colanode/client/lib';
import type { LocalNode } from '@colanode/client/types';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

import { fireClipboard, TestClipboard } from '../helpers/clipboard';

const text = (id: string, indent = 0): JSONContent => ({
  type: 'paragraph',
  attrs: { id, indent },
  content: [{ type: 'text', text: id }],
});
const node = (
  type: string,
  id: string,
  content?: JSONContent[],
  attrs = {}
): JSONContent => ({ type, attrs: { id, ...attrs }, content });
const item = (id: string, ...inside: JSONContent[]) =>
  node('listItem', id, [text(`${id} text`), ...inside]);
const list = (id: string, ...items: JSONContent[]) =>
  node('bulletList', id, items);
const columns = (...contents: JSONContent[][]) =>
  node(
    'columnList',
    'columns',
    contents.map((content, index) => node('column', `column-${index}`, content))
  );

// Text, the id of what has no text, and [the inside] of everything else.
const outline = (parent: ProseMirrorNode): string =>
  parent.children
    .map((child) =>
      child.isTextblock
        ? child.textContent || '_'
        : child.isLeaf
          ? child.attrs.id
          : `[${outline(child)}]`
    )
    .join(' ');

const focused = () => document.activeElement as HTMLElement;
const executeMutation = vi.fn();
let original: typeof HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () =>
    new DOMRect(100, 40, 400, 20);
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  executeMutation.mockReset().mockResolvedValue({ success: true });
  info.mockReset();
  closed.clear();
  nodes.clear();
  nodes.set('space', { id: 'space', type: 'space', parentId: null });
  nodes.set('here', { id: 'here', type: 'page', parentId: 'space' });
  for (const [id, type] of [
    ['page', 'page'],
    ['folder', 'folder'],
    ['file', 'file'],
  ])
    nodes.set(id!, {
      id,
      type,
      name: `My ${id}`,
      mimeType: 'text/plain',
      parentId: 'here',
    });
});
afterEach(() => {
  cleanup();
  HTMLElement.prototype.getBoundingClientRect = original;
});

const open = async (content: JSONContent[], canEdit = true) => {
  window.colanode = { executeMutation } as never;
  const ydoc = new YDoc();
  ydoc.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: mapContentsToBlocks('here', content, new Map()),
  });
  const rendered = render(
    <AppContext.Provider value={{ type: 'web' } as never}>
      <WorkspaceContext.Provider
        value={
          {
            userId: 'actor',
            accountId: 'account',
            workspaceId: 'workspace',
            collections: { nodes },
          } as never
        }
      >
        <DocumentEditor
          node={{ id: 'here', rootId: 'space', type: 'page' } as LocalNode}
          state={{ state: ydoc.getState() } as never}
          updates={[]}
          canEdit={canEdit}
        />
      </WorkspaceContext.Provider>
    </AppContext.Provider>
  );
  const editor = await waitFor(() => {
    const element = rendered.container.querySelector<
      HTMLElement & { editor: Editor }
    >('.tiptap');
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  const at = (id: string) => findNodePosById(editor.state.doc, id)!;
  const read = () => outline(editor.state.doc);
  const select = (id: string) =>
    act(() => {
      editor.view.focus();
      editor.view.dispatch(
        editor.state.tr.setSelection(
          NodeSelection.create(editor.state.doc, at(id))
        )
      );
    });
  const caret = (id: string, where: 'start' | 'end') =>
    act(() => {
      editor.view.focus();
      const pos = at(id) + 1;
      const size = editor.state.doc.nodeAt(at(id))!.content.size;
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(
            editor.state.doc,
            where === 'start' ? pos : pos + size
          )
        )
      );
    });
  const press = async (key: string, init = {}) => {
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key,
        keyCode: { Backspace: 8, Delete: 46, Enter: 13 }[key] ?? 0,
        ...init,
      });
    });
  };
  const menu = async (id: string) => {
    const pos = at(id);
    const { doc } = editor.state;
    if (doc.nodeAt(pos)!.attrs.container) {
      // Its handle is on the strip above its first block, so that takes a layout.
      const place = (at: number, top: number) => {
        (editor.view.nodeDOM(at) as HTMLElement).getBoundingClientRect = () =>
          new DOMRect(100, top, 400, 5);
      };
      doc.forEach((_, offset) =>
        place(offset, offset < pos ? 40 : offset > pos ? 60 : 45)
      );
      place(pos + 1, 55);
    }
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({
      pos: editor.state.doc.nodeAt(pos)!.isLeaf ? pos : pos + 1,
      inside: pos,
    });
    fireEvent.mouseMove(editor.view.nodeDOM(pos) as HTMLElement, {
      clientX: 120,
      clientY: 50,
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Block actions' })
    );
    expect((editor.state.selection as NodeSelection).node.attrs.id).toBe(id);
    return screen.findByRole('menu', { name: 'Block actions' });
  };
  // Where the next letter goes, as "text|".
  const typingAt = () => {
    const { $from, empty } = editor.state.selection;
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
    expect(empty).toBe(true);
    const { textContent } = $from.parent;
    return `${textContent.slice(0, $from.parentOffset)}|${textContent.slice($from.parentOffset)}`;
  };
  return { editor, at, read, select, caret, press, menu, typingAt };
};

const structures: [string, JSONContent[], string, string, string][] = [
  [
    'a paragraph and what is nested under it',
    [text('a'), text('b'), text('c', 1), text('d', 2), text('e')],
    'b',
    'a e',
    'a|',
  ],
  [
    'a list item with its nested list',
    [
      text('a'),
      list('l', item('one'), item('two', list('m', item('in'))), item('three')),
      text('z'),
    ],
    'two',
    'a [[one text] [three text]] z',
    'one text|',
  ],
  [
    'the last item of a list, with the list',
    [text('a'), list('l', item('one')), text('z')],
    'one',
    'a z',
    'a|',
  ],
  [
    'the last item of a nested list',
    [list('l', item('one', list('m', item('in')))), text('z')],
    'in',
    '[[one text]] z',
    'one text|',
  ],
  [
    'a to-do',
    [
      text('a'),
      node('taskList', 't', [
        node('taskItem', 'do', [text('do text')]),
        node('taskItem', 'done', [text('done text')]),
      ]),
      text('z'),
    ],
    'do',
    'a [[done text]] z',
    '|done text',
  ],
  [
    'a toggle with its body',
    [text('a'), node('toggle', 't', [text('sum'), text('body')]), text('z')],
    't',
    'a z',
    'a|',
  ],
  [
    'a Container with its contents',
    [
      text('a'),
      node('blockquote', 'box', [text('b'), text('c')], { container: true }),
      text('z'),
    ],
    'box',
    'a z',
    'a|',
  ],
  [
    'the only block of a Container',
    [node('blockquote', 'box', [text('b')], { container: true }), text('z')],
    'b',
    '[_] z',
    '|',
  ],
  [
    'the only block of a column',
    [text('a'), columns([text('l')], [text('r')]), text('z')],
    'r',
    'a [[l] [_]] z',
    '|',
  ],
  [
    'the only block of a table cell',
    [
      node('table', 'table', [
        node('tableRow', 'row', [
          node('tableCell', 'left', [text('l')]),
          node('tableCell', 'right', [text('r')]),
        ]),
      ]),
      text('z'),
    ],
    'l',
    '[[[_] [r]]] z',
    '|',
  ],
  ['the only block of the page', [text('a')], 'a', '_', '|'],
  ['the first block', [text('a'), text('b')], 'a', 'b', '|b'],
  [
    'a block below a toggle',
    [node('toggle', 't', [text('sum'), text('body')]), text('b'), text('z')],
    'b',
    '[sum body] z',
    'sum|',
  ],
  [
    'an embedded page',
    [text('a'), node('page', 'page'), text('z')],
    'page',
    'a z',
    'a|',
  ],
];

describe('deleting a block', () => {
  it.each(structures)(
    'takes %s, by key, and one undo restores it',
    async (_, content, id, after, caret) => {
      const { read, select, press, typingAt } = await open(content);
      const before = read();
      for (const key of ['Backspace', 'Delete']) {
        select(id);
        await press(key);
        expect(read()).toBe(after);
        expect(typingAt()).toBe(caret);
        await press('z', { ctrlKey: true });
        expect(read()).toBe(before);
      }
    }
  );

  // The handle points at a table as a whole.
  const withHandle = structures.filter(
    ([name]) => !/of a table cell/.test(name)
  );
  it.each(withHandle)('takes %s, from the menu', async (_, ...rest) => {
    const [content, id, after, caret] = rest;
    const { editor, read, menu, typingAt } = await open(content);
    await menu(id);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(read()).toBe(after);
    expect(typingAt()).toBe(caret);
    expect(editor.view.hasFocus()).toBe(true);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it.each(['Delete', 'Backspace'])(
    'takes %s while the menu is open',
    async (key) => {
      const { editor, read, menu, press, typingAt } = await open([
        text('a'),
        text('b'),
        text('c', 1),
        text('d'),
      ]);
      const opened = await menu('b');
      await waitFor(() => expect(opened).toContainElement(focused()));

      // Neither a held key nor one that edits a field of the menu counts.
      await press(key, { repeat: true });
      const field = opened.appendChild(document.createElement('input'));
      fireEvent.keyDown(field, { key });
      field.remove();
      expect(read()).toBe('a b c d');

      // The list to choose a type from does not use these keys itself.
      act(() => screen.getByRole('combobox', { name: 'Turn into' }).focus());
      await press(key);
      expect(read()).toBe('a d');
      expect(typingAt()).toBe('a|');
      await waitFor(() =>
        expect(screen.queryByRole('menu')).not.toBeInTheDocument()
      );
      expect(editor.view.hasFocus()).toBe(true);
    }
  );

  it('takes the key after the menu is closed', async () => {
    const { read, menu, press } = await open([
      text('a'),
      text('b'),
      text('c', 1),
      text('d'),
    ]);
    fireEvent.keyDown(await menu('b'), { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    );
    await press('Delete');
    expect(read()).toBe('a d');
  });

  it('is undone without the text typed just before it', async () => {
    const { editor, read, caret, select, press, typingAt } = await open([
      text('a'),
      text('b'),
      text('c', 1),
    ]);
    caret('a', 'end');
    act(() => editor.view.dispatch(editor.state.tr.insertText('!')));
    select('b');
    await press('Backspace');
    expect(read()).toBe('a!');
    await press('z', { ctrlKey: true });
    expect(read()).toBe('a! b c');
    expect(typingAt()).toBe('a!|');
    await press('z', { ctrlKey: true });
    expect(read()).toBe('a b c');
  });

  it.each([
    ['z', { shiftKey: true }],
    ['Z', { shiftKey: true }],
    ['y', {}],
    ['Y', {}],
  ])('is redone with %s %o', async (key, modifiers) => {
    const { read, select, press } = await open([text('a'), text('z')]);
    select('a');
    await press('Delete');
    await press('z', { ctrlKey: true });
    expect(read()).toBe('a z');
    await press(key, { ctrlKey: true, ...modifiers });
    expect(read()).toBe('z');
    // With Caps Lock on.
    await press('Z', { ctrlKey: true });
    expect(read()).toBe('a z');
  });

  it('is saved without waiting', async () => {
    const { select, press } = await open([text('a'), text('b')]);
    select('b');
    await press('Backspace');
    expect(executeMutation).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'document.update', documentId: 'here' })
    );
    // Only the body changes. What the block showed is not deleted.
    expect(
      executeMutation.mock.calls.every(
        ([mutation]) => mutation.type === 'document.update'
      )
    ).toBe(true);
  });

  it('is not offered to a reader', async () => {
    const { read, select, press } = await open([text('a'), text('b')], false);
    fireEvent.mouseMove(document.body, { clientX: 120, clientY: 50 });
    expect(screen.queryByRole('button', { name: 'Block actions' })).toBeNull();
    select('b');
    await press('Backspace');
    await press('Delete');
    expect(read()).toBe('a b');
  });
});

describe('erasing text next to an embedded item', () => {
  it.each([
    ['Backspace', 'b', 'start'],
    ['Delete', 'a', 'end'],
  ] as const)('%s never takes the item', async (key, id, where) => {
    const { read, caret, press } = await open([
      text('a'),
      node('page', 'page'),
      text('b'),
    ]);
    caret(id, where);
    for (let count = 0; count < 4; count++) {
      await press(key, { repeat: count > 0 });
      await press(key);
    }
    expect(read()).toBe('a page b');
  });

  it.each([
    ['Backspace', 'a page folder b'],
    ['Delete', 'a page _ folder b'],
  ])('%s on an empty line takes neither item', async (key, after) => {
    const { read, caret, press } = await open([
      text('a'),
      node('page', 'page'),
      node('paragraph', 'empty'),
      node('folder', 'folder'),
      text('b'),
    ]);
    caret('empty', 'start');
    for (let count = 0; count < 3; count++) await press(key);
    expect(read()).toBe(after);
  });

  it('takes an item that was selected on purpose afterwards', async () => {
    const { read, caret, select, press } = await open([
      text('a'),
      node('page', 'page'),
      text('b'),
    ]);
    caret('b', 'start');
    await press('Backspace');
    select('page');
    await press('Backspace', { repeat: true });
    expect(read()).toBe('a page b');
    await press('Backspace');
    expect(read()).toBe('a b');
  });
});

describe('a selected block', () => {
  const nested = [text('a'), text('b'), text('c', 1), text('d', 2), text('e')];
  const box = () => document.querySelector('[data-block-selection]');

  it('is drawn as one area with the blocks nested under it', async () => {
    const { editor, at, select, caret } = await open(nested);
    ['a', 'b', 'c', 'd', 'e'].forEach((id, index) => {
      (editor.view.nodeDOM(at(id)) as HTMLElement).getBoundingClientRect = () =>
        new DOMRect(100 + index * 10, index * 30, 400 - index * 10, 20);
    });
    editor.view.dom.parentElement!.getBoundingClientRect = () =>
      new DOMRect(100, 0, 400, 150);
    select('b');
    expect(box()).toHaveStyle({
      left: '10px',
      top: '30px',
      width: '390px',
      height: '80px',
    });
    expect(editor.view.dom.contains(box())).toBe(false);
    caret('a', 'end');
    expect(box()).toBeNull();
    select('d');
    expect(box()).toHaveStyle({ top: '90px', height: '20px' });
    expect(editor.view.nodeDOM(at('d'))).toHaveClass(
      'ProseMirror-selectednode'
    );
  });

  it('is copied and cut with the blocks nested under it', async () => {
    const { editor, read, select } = await open(nested);
    for (const type of ['copy', 'cut']) {
      select('b');
      const setData = vi.fn();
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { clipboardData: { clearData: vi.fn(), setData } });
      act(() => {
        editor.view.dom.dispatchEvent(event);
      });
      const html = setData.mock.calls.find(
        ([kind]) => kind === 'text/html'
      )![1];
      const copied = new DOMParser().parseFromString(html, 'text/html');
      expect(copied.body.textContent).toBe('bcd');
    }
    expect(read()).toBe('a e');
  });

  it('is typed into, not replaced', async () => {
    const { editor, read, select } = await open([
      text('a'),
      text('b', 1),
      node('page', 'page'),
      text('z'),
    ]);
    for (const id of ['a', 'page']) {
      select(id);
      fireEvent.keyPress(editor.view.dom, { key: '!', charCode: 33 });
    }
    expect(read()).toBe('a! b page z');
  });

  const paste = (editor: Editor) => {
    const data: Record<string, string> = { 'text/html': '<p>new</p>' };
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.assign(event, {
      clipboardData: { getData: (type: string) => data[type] ?? '', files: [] },
    });
    act(() => {
      editor.view.dom.dispatchEvent(event);
    });
  };

  it('takes a paste below it', async () => {
    const { editor, read, select } = await open([
      text('a'),
      text('b', 1),
      text('z'),
    ]);
    select('a');
    paste(editor);
    expect(read()).toBe('a b new z');
  });

  it.each(['file', 'folder'])(
    'stays when it is a %s, which cannot be pasted',
    async (id) => {
      const { editor, read, select } = await open([
        text('a'),
        node(id, id),
        text('z'),
      ]);
      const clipboard = new TestClipboard();
      select(id);
      act(() => {
        fireClipboard(editor.view.dom, 'copy', clipboard);
        fireClipboard(editor.view.dom, 'paste', clipboard);
      });
      expect(clipboard.getData('text/html')).toContain(id);
      expect(read()).toBe(`a ${id} z`);
      expect(info).toHaveBeenCalledOnce();
    }
  );

  it('and selected text stay when there is nothing to paste', async () => {
    const { editor, read, select } = await open([text('a'), text('z')]);
    const clipboard = new TestClipboard();
    clipboard.setData(
      'text/html',
      '<page id="exampledb" inline="true" data-pm-slice="0 0 []"></page>'
    );
    select('a');
    act(() => {
      fireClipboard(editor.view.dom, 'paste', clipboard);
    });
    act(() => {
      editor.view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, 1, 2)
        )
      );
    });
    act(() => {
      fireClipboard(editor.view.dom, 'paste', clipboard);
    });
    expect(read()).toBe('a z');
    expect(info).toHaveBeenCalledTimes(2);
  });

  it('takes a paste as one step when a save is due', async () => {
    const { editor, read, caret, select, press } = await open([
      text('a'),
      text('z'),
    ]);
    vi.useFakeTimers();
    try {
      caret('z', 'end');
      act(() => editor.view.dispatch(editor.state.tr.insertText('!')));
      // The time to save has passed, but its timer has not run yet.
      vi.setSystemTime(Date.now() + 700);
      select('a');
      paste(editor);
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(read()).toBe('a new z!');
      // A second save would be a second step to undo.
      expect(executeMutation).toHaveBeenCalledTimes(1);
      await press('z', { ctrlKey: true });
      expect(['a z!', 'a z']).toContain(read());
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('undoing the paste of a database cut from another page', () => {
  const wait = (ms: number) =>
    act(() => new Promise((resolve) => setTimeout(resolve, ms)));
  // The id of the block, and the database it is a linked view of.
  const databases = (editor: Editor) => {
    const found: [string, string | null][] = [];
    editor.state.doc.descendants(({ type, attrs }) => {
      if (type.name === 'database')
        found.push([attrs.id, attrs.sourceDatabaseId]);
    });
    return found;
  };
  const linked = [[expect.stringMatching(/bl$/), 'adb']];

  it.each([
    ['has not loaded', 'missing'],
    ['cannot move', 'refused'],
    ['moves', 'moved'],
  ])('never shows it as its place when it %s', async (_, outcome) => {
    if (outcome !== 'missing')
      nodes.set('adb', {
        id: 'adb',
        type: 'database',
        name: 'Shots',
        parentId: 'elsewhere',
      });
    executeMutation.mockImplementation(async (input) => {
      if (input.type !== 'node.move') return { success: true };
      // Longer than it takes to save the paste.
      await new Promise((resolve) => setTimeout(resolve, 800));
      const result =
        outcome === 'refused'
          ? { status: 'blocked', reason: 'cycle' }
          : input.action === 'preview'
            ? {
                status: 'ready',
                approval: 'yes',
                isSameSpace: true,
                invitedAbove: 0,
                audience: { keep: { gains: [], loses: [], changes: [] } },
              }
            : { status: 'applied', itemCount: 1 };
      return { success: true, output: { action: input.action, result } };
    });
    const { editor, caret, press } = await open([text('a'), text('z')]);
    const clipboard = new TestClipboard();
    clipboard.setData(
      'text/html',
      '<page id="adb" data-pm-slice="0 0 []"></page>'
    );
    clipboard.setData(
      'application/x-colanode-nodes',
      JSON.stringify({
        userId: 'actor',
        workspaceId: 'workspace',
        action: 'cut',
        nodes: [
          {
            id: 'adb',
            type: 'database',
            name: 'Shots',
            originalParentId: outcome === 'missing' ? undefined : 'elsewhere',
            linked: false,
            database: {
              id: 'adb',
              viewId: null,
              inline: true,
              cutFrom: 'elsewhere',
            },
          },
        ],
      })
    );
    caret('z', 'end');
    act(() => {
      fireClipboard(editor.view.dom, 'paste', clipboard);
    });
    await wait(2500);
    const settled = outcome === 'moved' ? [['adb', null]] : linked;
    expect(databases(editor)).toEqual(settled);

    const seen: unknown[] = [];
    for (const key of ['z', 'z', 'y', 'y']) {
      await press(key, { ctrlKey: true });
      seen.push(databases(editor));
    }
    // A step back from the move itself is a linked view as well.
    expect(seen).toEqual(
      outcome === 'moved'
        ? [linked, [], linked, settled]
        : [[], [], linked, linked]
    );
  });
});

describe('what the menu says before deleting', () => {
  const note = () => {
    const button = screen.getByRole('menuitem', { name: 'Delete' });
    const id = button.getAttribute('aria-describedby');
    return id ? document.getElementById(id)!.textContent : null;
  };

  it('mentions blocks hidden in a closed toggle', async () => {
    const content = [
      node('toggle', 't', [text('sum'), text('b'), text('c')]),
      text('z'),
    ];
    const { menu } = await open(content);
    await menu('t');
    expect(note()).toBeNull();
    cleanup();
    closed.add('t');
    const again = await open(content);
    await again.menu('t');
    expect(note()).toBe('Includes 2 hidden blocks in a closed toggle.');
  });

  it.each([
    ['page', 'Embedded pages, folders and databases are kept in the sidebar.'],
    ['file', 'Files are kept, but the sidebar does not list them.'],
  ])('says where an embedded %s is kept', async (id, expected) => {
    const { menu } = await open([node(id, id), text('z')]);
    await menu(id);
    expect(note()).toBe(expected);
  });

  it('warns about a page that the sidebar does not list', async () => {
    nodes.set('here', { id: 'here', type: 'record', parentId: 'space' });
    const { menu } = await open([node('page', 'page'), text('z')]);
    await menu('page');
    expect(note()).toBe('"My page" is kept, but the sidebar does not list it.');
  });
});
