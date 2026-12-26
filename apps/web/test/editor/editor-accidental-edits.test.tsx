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

it.each([
  ['a. ', 'orderedList', { type: 'a' }],
  ['i. ', 'orderedList', { type: 'i' }],
  ['1. ', 'orderedList', { type: null }],
  ['" ', 'blockquote', {}],
  ['> ', 'blockquote', {}],
])('turns a line that starts with %j into %s', async (typed, name, attrs) => {
  const { editor, type } = await open([line('a')]);
  type(`${typed}text`);
  const block = editor.state.doc.firstChild!;
  expect(block.type.name).toBe(name);
  expect(block.attrs).toMatchObject(attrs);
  expect(block.textContent).toBe('text');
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
  expect(checked()).toEqual(['Text: Blue', 'Background: Yellow']);
  rerender(
    <BlockFormatControls editor={editor} blockId="b" onApplied={() => {}} />
  );
  expect(checked()).toEqual(['Background: Default']);
  expect(screen.getByText('Mixed')).toBeInTheDocument();
});
