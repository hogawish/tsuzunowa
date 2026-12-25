import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import TiptapDocument from '@tiptap/extension-document';
import TiptapText from '@tiptap/extension-text';
import { UndoRedo } from '@tiptap/extensions';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@colanode/ui/components/pages/shared-database', () => ({
  SharedDatabaseBlock: () => (
    <div>
      <span>Column</span>
      <input defaultValue="Cell" />
    </div>
  ),
}));

import { BlockSelectionExtension } from '@colanode/ui/editor/extensions/block-selection';
import { EmbeddedDatabaseExtension } from '@colanode/ui/editor/extensions/embedded-database';
import { ParagraphNode } from '@colanode/ui/editor/extensions/paragraph';
import { sharedPageReferenceNodes } from '@colanode/ui/editor/extensions/shared-page-reference';

const paragraph = (text: string) => ({
  type: 'paragraph',
  content: [{ type: 'text', text }],
});
// "Before" is 0 to 8, so the database is at 8.
const DATABASE = 8;
let editor: Editor;
let view: ReturnType<typeof render>;

const open = async (inline: boolean) => {
  editor = new Editor({
    extensions: [
      TiptapDocument,
      TiptapText,
      ParagraphNode,
      BlockSelectionExtension,
      ...sharedPageReferenceNodes,
      EmbeddedDatabaseExtension,
      UndoRedo,
    ],
    content: {
      type: 'doc',
      content: [
        paragraph('Before'),
        { type: 'database', attrs: { id: 'db', inline } },
        paragraph('After'),
      ],
    },
  });
  view = render(<EditorContent editor={editor} />);
  await waitFor(() => view.getByText('Column'));
  // jsdom has no layout to find a position from.
  vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({
    pos: DATABASE,
    inside: DATABASE,
  });
};
const click = (target: Element) =>
  act(() => {
    fireEvent.mouseDown(target);
    fireEvent.mouseUp(target);
  });
const isSelected = () => editor.state.selection instanceof NodeSelection;
const text = () => editor.state.doc.textContent;

beforeEach(() => open(true));
afterEach(() => {
  view.unmount();
  act(() => editor.destroy());
});

it('does not select the database when something in it is clicked', () => {
  click(view.getByText('Column'));
  expect(isSelected()).toBe(false);
});

it('still selects a database that is only a link', async () => {
  view.unmount();
  editor.destroy();
  await open(false);
  click(view.getByText('Column'));
  expect(isSelected()).toBe(true);
});

it.each(['input', '[data-embedded-database]'])(
  'drops a selection of the database once %s in it has the focus',
  (target) => {
    act(() => void editor.commands.setNodeSelection(DATABASE));
    expect(isSelected()).toBe(true);
    act(() => view.container.querySelector<HTMLElement>(target)!.focus());
    expect(isSelected()).toBe(false);
    expect(editor.state.selection.empty).toBe(true);
  }
);

it.each(['setNodeSelection', 'selectAll'] as const)(
  'drops what %s selected once something in the database is clicked',
  (command) => {
    act(() => void editor.commands[command](DATABASE));
    expect(editor.state.selection.empty).toBe(false);
    click(view.getByText('Column'));
    expect(editor.state.selection.empty).toBe(true);
  }
);

it('leaves the page alone when pasting or cutting with the focus in it', () => {
  act(() => {
    editor.commands.setTextSelection({ from: 1, to: 7 });
    view.container
      .querySelector<HTMLElement>('[data-embedded-database]')!
      .focus();
  });
  const target = view.getByText('Column');
  const clipboardData = { getData: () => 'pasted', files: [], items: [] };
  act(() => {
    fireEvent.paste(target, { clipboardData });
    fireEvent.cut(target, { clipboardData });
  });
  expect(text()).toBe('BeforeAfter');
});

it('undoes an edit of the page with the focus on blank space in it', () => {
  act(() => void editor.commands.insertContentAt(1, 'New '));
  const blank = view.container.querySelector('[data-embedded-database]')!;
  // False when the browser is kept from undoing by itself.
  let left = true;
  act(() => {
    left = fireEvent.keyDown(blank, { key: 'z', ctrlKey: true });
  });
  expect(left).toBe(false);
  expect(text()).toBe('BeforeAfter');
  // The text of a cell has its own undo.
  expect(
    fireEvent.keyDown(view.container.querySelector('input')!, {
      key: 'z',
      ctrlKey: true,
    })
  ).toBe(true);
});

it('still deletes the database selected as a block', () => {
  act(() => void editor.commands.setNodeSelection(DATABASE));
  act(() => void fireEvent.keyDown(editor.view.dom, { key: 'Delete' }));
  expect(editor.state.doc.childCount).toBe(2);
  expect(text()).toBe('BeforeAfter');
});
