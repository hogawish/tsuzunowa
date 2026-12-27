import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { type Editor, type JSONContent } from '@tiptap/core';
import { AllSelection, NodeSelection, TextSelection } from '@tiptap/pm/state';
import { beforeEach, expect, it, vi } from 'vitest';

import { mapContentsToBlocks } from '@colanode/client/lib/editor';
import type { LocalNode } from '@colanode/client/types';
import { richTextContentSchema } from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { BlockFormatControls } from '@colanode/ui/editor/menus/block-format-controls';
import { isNewOwnPage } from '@colanode/ui/lib/new-page';

vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/hooks/use-toggle-open', () => ({
  useToggleOpen: () => [true, vi.fn()],
}));
vi.mock('@colanode/ui/editor/menus', () => ({
  ActionMenu: () => null,
  ToolbarMenu: () => null,
}));

beforeEach(() => {
  // JSDOM lacks layout geometry used by ProseMirror's selection scrolling.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

const line = (
  id: string,
  text = '',
  marks?: JSONContent['marks']
): JSONContent => ({
  type: 'paragraph',
  attrs: { id },
  ...(text && { content: [{ type: 'text', text, marks }] }),
});

const open = async (content: JSONContent[]) => {
  window.colanode = {
    executeMutation: vi.fn().mockResolvedValue({ success: true }),
  } as never;
  const ydoc = new YDoc();
  ydoc.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: mapContentsToBlocks('page', content, new Map()),
  });
  const { container } = render(
    <AppContext.Provider value={{ type: 'web' } as never}>
      <WorkspaceContext.Provider
        value={
          { userId: 'me', workspaceId: 'workspace', collections: {} } as never
        }
      >
        <DocumentEditor
          node={{ id: 'page', rootId: 'space', type: 'page' } as LocalNode}
          state={{ state: ydoc.getState() } as never}
          updates={[]}
          canEdit
          autoFocus="start"
        />
      </WorkspaceContext.Provider>
    </AppContext.Provider>
  );
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor: Editor }>(
      '.tiptap'
    );
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  const selectAll = () =>
    act(() => {
      fireEvent.keyDown(editor.view.dom, { key: 'a', ctrlKey: true });
    });
  const type = (text: string) =>
    act(() => {
      for (const letter of text) {
        const { from, to } = editor.state.selection;
        const insert = () => editor.state.tr.insertText(letter, from, to);
        if (
          !editor.view.someProp('handleTextInput', (handle) =>
            handle(editor.view, from, to, letter, insert)
          )
        )
          editor.view.dispatch(insert());
      }
    });
  return { editor, selectAll, type };
};
// The editor takes the focus in a later task.
const settle = () => act(() => new Promise((done) => setTimeout(done, 50)));

it('puts the caret in an empty body, and not in one with text', async () => {
  const empty = await open([line('a')]);
  await settle();
  expect(empty.editor.view.hasFocus()).toBe(true);
  act(() => empty.editor.view.dom.blur());

  const written = await open([line('a', 'alpha')]);
  await settle();
  expect(written.editor.view.hasFocus()).toBe(false);
});

it('takes only a page this person has just made for a new one', () => {
  const page = (createdBy: string, age: number) => ({
    createdBy,
    createdAt: new Date(Date.now() - age).toISOString(),
  });
  expect(isNewOwnPage(page('me', 1_000), 'me')).toBe(true);
  expect(isNewOwnPage(page('someone', 1_000), 'me')).toBe(false);
  expect(isNewOwnPage(page('me', 3_600_000), 'me')).toBe(false);
});

it('selects the text of the block first and the page second', async () => {
  const { editor, selectAll, type } = await open([
    line('a', 'alpha'),
    line('b', 'beta'),
  ]);
  act(() => editor.commands.setTextSelection(10));
  selectAll();
  expect(editor.state.selection).toBeInstanceOf(TextSelection);
  expect(editor.state.selection.$from.parent.textContent).toBe('beta');
  expect(editor.state.selection.content().content.textBetween(0, 6)).toBe(
    'beta'
  );
  type('x');
  expect(editor.state.doc.firstChild!.textContent).toBe('alpha');
  expect(editor.state.doc.child(1).textContent).toBe('x');

  selectAll();
  selectAll();
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
});

it('selects an empty block before the page, and the page from a block', async () => {
  const { editor, selectAll, type } = await open([
    line('a', 'alpha'),
    line('b'),
    line('c', 'gamma'),
  ]);
  act(() => editor.commands.setTextSelection(8));
  selectAll();
  expect(editor.state.selection).toBeInstanceOf(NodeSelection);
  type('x');
  expect(editor.state.doc.textBetween(0, 16, '|')).toBe('alpha|x|gamma');

  act(() => editor.commands.setNodeSelection(0));
  selectAll();
  expect(editor.state.selection).toBeInstanceOf(AllSelection);
});

it('does not let the browser select the page while text is composed', async () => {
  const { editor } = await open([line('a', 'alpha'), line('b', 'beta')]);
  const press = (init: KeyboardEventInit) =>
    fireEvent.keyDown(editor.view.dom, {
      key: 'a',
      isComposing: true,
      ...init,
    });
  expect(press({ ctrlKey: true })).toBe(false);
  expect(press({ metaKey: true })).toBe(false);
  expect(press({})).toBe(true);
});

it.each([
  ['a. ', 'orderedList', { type: 'a' }],
  ['i. ', 'orderedList', { type: 'i' }],
  ['1. ', 'orderedList', { type: null }],
  ['" ', 'blockquote', {}],
  ['> ', 'toggle', { headingLevel: null }],
])('turns a line that starts with %j into %s', async (typed, name, attrs) => {
  const { editor, type } = await open([line('a')]);
  type(`${typed}text`);
  const block = editor.state.doc.firstChild!;
  expect(block.type.name).toBe(name);
  expect(block.attrs).toMatchObject(attrs);
  expect(block.textContent).toBe('text');
});

it('makes a toggle of a line in place, and gives back what was typed', async () => {
  const { editor, type } = await open([line('a', 'alpha'), line('b', 'beta')]);
  act(() => editor.commands.setTextSelection(1));
  type('> ');
  expect(editor.state.doc.firstChild!.type.name).toBe('toggle');
  expect(editor.state.doc.firstChild!.textContent).toBe('alpha');
  expect(editor.state.doc.child(1).textContent).toBe('beta');
  act(() => {
    fireEvent.keyDown(editor.view.dom, { key: 'Backspace', keyCode: 8 });
  });
  expect(editor.state.doc.firstChild!.type.name).toBe('paragraph');
  expect(editor.state.doc.firstChild!.textContent).toBe('> alpha');
});

it('keeps the level of a heading that becomes a toggle', async () => {
  const { editor, type } = await open([
    {
      type: 'heading2',
      attrs: { id: 'a' },
      content: [{ type: 'text', text: 'Title' }],
    },
  ]);
  act(() => editor.commands.setTextSelection(1));
  type('> ');
  expect(editor.state.doc.firstChild!.type.name).toBe('toggle');
  expect(editor.state.doc.firstChild!.attrs.headingLevel).toBe(2);
  expect(editor.state.doc.firstChild!.textContent).toBe('Title');
});

it('leaves the mark as text where a toggle cannot start', async () => {
  const { editor, type } = await open([
    {
      type: 'toggle',
      attrs: { id: 'a', headingLevel: 1 },
      content: [line('b', 'summary')],
    },
    {
      type: 'bulletList',
      attrs: { id: 'c' },
      content: [
        { type: 'listItem', attrs: { id: 'd' }, content: [line('e', 'item')] },
      ],
    },
  ]);
  act(() => editor.commands.setTextSelection(2));
  type('> ');
  const [toggle, list] = [0, 1].map((index) => editor.state.doc.child(index));
  expect(toggle!.textContent).toBe('> summary');
  expect(toggle!.attrs.headingLevel).toBe(1);
  act(() => editor.commands.setTextSelection(toggle!.nodeSize + 3));
  type('> ');
  expect(editor.state.doc.child(1).textContent).toBe('> item');
  expect(list!.type.name).toBe('bulletList');
});

it('starts a toggle inside a container and under another block', async () => {
  const { editor, type } = await open([
    {
      type: 'blockquote',
      attrs: { id: 'box', container: true },
      content: [line('a', 'boxed')],
    },
    line('b', 'above'),
    { ...line('c', 'nested'), attrs: { id: 'c', indent: 1 } },
  ]);
  act(() => editor.commands.setTextSelection(2));
  type('> ');
  const box = editor.state.doc.firstChild!;
  expect(box.type.name).toBe('blockquote');
  expect(box.firstChild!.type.name).toBe('toggle');

  act(() => editor.commands.setTextSelection(box.nodeSize + 7 + 1));
  type('> ');
  const nested = editor.state.doc.child(2);
  expect(nested.type.name).toBe('toggle');
  expect(nested.attrs.indent).toBe(1);
  expect(nested.firstChild!.attrs.indent).toBe(0);
});

it('pastes a Markdown quote as a quote', async () => {
  const { editor } = await open([line('a')]);
  act(() => {
    fireEvent.paste(editor.view.dom, {
      clipboardData: {
        getData: (type: string) => (type === 'text/plain' ? '> said' : ''),
        files: [],
        items: [],
        types: ['text/plain'],
      },
    });
  });
  const kinds: string[] = [];
  editor.state.doc.forEach((node) => {
    if (node.textContent === 'said') kinds.push(node.type.name);
  });
  expect(kinds).toEqual(['blockquote']);
});

it('shows which colors a block has now', async () => {
  const blue = [{ type: 'color', attrs: { color: 'blue' } }];
  const mixed = line('b', 'one', blue);
  mixed.content!.push({ type: 'text', text: ' two' });
  const { editor } = await open([
    {
      ...line('a', 'alpha', blue),
      attrs: { id: 'a', blockBackground: 'yellow' },
    },
    mixed,
  ]);
  const checked = () =>
    screen
      .getAllByRole('menuitemradio', { checked: true, hidden: true })
      .map((item) => item.getAttribute('aria-label'));
  const { rerender } = render(
    <BlockFormatControls editor={editor} blockId="a" onApplied={() => {}} />
  );
  expect(checked()).toEqual(['Align left', 'Text: Blue', 'Background: Yellow']);
  rerender(
    <BlockFormatControls editor={editor} blockId="b" onApplied={() => {}} />
  );
  expect(checked()).toEqual(['Align left', 'Background: Default']);
  expect(screen.getByText('Mixed')).toBeInTheDocument();
});
