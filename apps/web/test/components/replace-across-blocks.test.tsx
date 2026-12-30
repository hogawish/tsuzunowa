import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Block, RichTextContent } from '@colanode/core';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useBlocker: () => {},
}));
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
afterEach(cleanup);

const block = (
  id: string,
  type: string,
  parentId: string,
  text?: string
): Block => ({
  id,
  type,
  parentId,
  index: `a${id}`,
  ...(text && { content: [{ type: 'text', text }] }),
});
const cell = (id: string, row: string, text: string) => [
  block(id, 'tableCell', row),
  block(`${id}p`, 'paragraph', id, text),
];
const content: RichTextContent = {
  type: 'rich_text',
  blocks: Object.fromEntries(
    [
      block('1', 'paragraph', 'page', 'Above here'),
      block('2', 'codeBlock', 'page', 'const x = 1'),
      block('3', 'table', 'page'),
      block('4', 'tableRow', '3'),
      ...cell('5', '4', 'one'),
      ...cell('6', '4', 'two'),
      block('7', 'paragraph', 'page', 'Below here'),
    ].map((entry) => [entry.id, entry])
  ),
};

const open = async () => {
  const { container } = render(
    <SharedPageEditor
      pageId="page"
      content={content}
      onSave={async () => false}
      onLocked={() => {}}
      onUnsupported={() => {}}
    />
  );
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor: Editor }>(
      '.tiptap'
    );
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  const { dom } = editor.view;
  const settle = () => act(() => new Promise((done) => setTimeout(done, 30)));
  await settle();
  const at = (text: string) => {
    let found = 0;
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === text) found = pos;
    });
    return found;
  };
  return {
    editor,
    text: () =>
      editor.state.doc.textBetween(0, editor.state.doc.content.size, '|'),
    select: (from: [string, number], to: [string, number]) =>
      act(() => {
        editor.view.focus();
        editor.commands.setTextSelection({
          from: at(from[0]) + from[1],
          to: at(to[0]) + to[1],
        });
      }),
    /** The browser writes it, unless the editor has done so. */
    input: async (inputType: string, data: string | null = null) => {
      const event = new InputEvent('beforeinput', {
        inputType,
        data,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        dom.dispatchEvent(event);
        if (event.defaultPrevented) return;
        const range = document.getSelection()!.getRangeAt(0);
        range.deleteContents();
        if (data) range.insertNode(document.createTextNode(data));
      });
      await settle();
      return event;
    },
  };
};

it.each([
  ['insertText', 'hello', 'Abhello'],
  ['insertReplacementText', 'hello', 'Abhello'],
  ['deleteContentBackward', null, 'Ab'],
  ['deleteWordForward', null, 'Ab'],
])(
  'replaces blocks that React draws with %s',
  async (inputType, data, start) => {
    const { select, input, text, editor } = await open();
    await select(['Above here', 2], ['two', 1]);
    expect((await input(inputType, data)).defaultPrevented).toBe(true);
    expect(text().startsWith(start)).toBe(true);
    expect(text()).not.toContain('const x');
    expect(text()).toContain('wo');
    expect(text()).toContain('Below here');
    expect(editor.view.dom.textContent).not.toContain('const x');
    expect(editor.view.dom.textContent).toContain('Below here');
  }
);

it('leaves text within one block, and a paste, to the browser', async () => {
  const { select, input } = await open();
  await select(['Above here', 2], ['Above here', 5]);
  expect((await input('insertText', 'x')).defaultPrevented).toBe(false);
  await select(['Above here', 2], ['Below here', 5]);
  expect((await input('deleteByCut')).defaultPrevented).toBe(false);
});
