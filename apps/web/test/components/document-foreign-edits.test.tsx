import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import type { LocalNode } from '@colanode/client/types';
import { type RichTextContent, richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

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
  vi.stubGlobal('eventBus', eventBus);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const LINES = ['First line', 'Second line', 'Third line', 'Fourth line'];
const content: RichTextContent = {
  type: 'rich_text',
  blocks: Object.fromEntries(
    LINES.map((text, index) => [
      `block${index}`,
      {
        id: `block${index}`,
        type: 'paragraph',
        parentId: 'page',
        index: `a${index}`,
        content: [{ type: 'text', text }],
      },
    ])
  ),
};

const open = async (kind: 'page' | 'shared page' = 'page') => {
  const saves = vi.fn(async () => ({ success: true }));
  vi.stubGlobal('colanode', { executeMutation: saves });
  const doc = new YDoc();
  doc.update(richTextContentSchema, content);
  const { container } = render(
    kind === 'page' ? (
      <AppContext.Provider value={{ type: 'web' }}>
        <WorkspaceContext.Provider
          value={
            {
              userId: 'actor',
              accountId: 'account',
              workspaceId: 'workspace',
              collections: {},
            } as never
          }
        >
          <DocumentEditor
            node={{ id: 'page', rootId: 'space', type: 'page' } as LocalNode}
            state={{
              id: 'page',
              revision: '1',
              state: encodeState(doc.getState()),
            }}
            updates={[]}
            canEdit
          />
        </WorkspaceContext.Provider>
      </AppContext.Provider>
    ) : (
      <SharedPageEditor
        pageId="page"
        content={content}
        onSave={async () => false}
        onLocked={() => {}}
        onUnsupported={() => {}}
      />
    )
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
  const text = (line: number) => {
    const walker = document.createTreeWalker(
      dom.querySelectorAll('p')[line]!,
      NodeFilter.SHOW_TEXT
    );
    return walker.nextNode() as Text;
  };
  return {
    editor,
    saves,
    settle,
    dom,
    text,
    /** With the caret at the end of a line. */
    caret: (line: number) =>
      act(() => {
        editor.view.focus();
        let end = 0;
        editor.state.doc.forEach((node, offset, index) => {
          if (index === line) end = offset + node.nodeSize - 1;
        });
        editor.commands.setTextSelection(end);
      }),
    announce: (type = 'beforeinput') =>
      dom.dispatchEvent(new InputEvent(type, { bubbles: true })),
    lines: () =>
      editor
        .getJSON()
        .content!.map((block) => block.content?.[0]?.text ?? '')
        .slice(0, 4),
    shown: () =>
      [...dom.querySelectorAll('p')].slice(0, 4).map((p) => p.textContent),
  };
};

it.each(['page', 'shared page'] as const)(
  'takes over no text that something else put into a %s',
  async (kind) => {
    const { text, lines, shown, settle, saves } = await open(kind);
    text(1).data = 'Replaced';
    await settle();
    expect(lines()).toEqual(LINES);
    expect(shown()).toEqual(LINES);
    text(2).parentElement!.remove();
    await settle();
    expect(lines()).toEqual(LINES);
    expect(shown()).toEqual(LINES);
    expect(saves).not.toHaveBeenCalled();
  }
);

it.each(['page', 'shared page'] as const)(
  'saves only the typed letter in a line of a %s that was changed before',
  async (kind) => {
    const { text, caret, announce, lines, shown, settle } = await open(kind);
    text(1).data = 'Replaced';
    text(3).parentElement!.remove();
    await settle();
    await caret(1);
    announce();
    text(1).data += '!';
    announce('input');
    await settle();
    const typed = [LINES[0], 'Second line!', ...LINES.slice(2)];
    expect(lines()).toEqual(typed);
    expect(shown()).toEqual(typed);
  }
);

it('leaves the text being composed alone when another line is changed', async () => {
  const { editor, dom, text, caret, lines, shown, settle } = await open();
  await caret(1);
  dom.dispatchEvent(new CompositionEvent('compositionstart'));
  const composed = text(1);
  composed.data += 'に';
  await settle();
  for (let round = 0; round < 5; round++) {
    text(3).data = 'Replaced';
    await settle();
  }
  expect(text(1)).toBe(composed);
  expect(editor.view.composing).toBe(true);
  expect(editor.isEditable).toBe(true);
  composed.data = 'Second line日';
  dom.dispatchEvent(new CompositionEvent('compositionend', { data: '日' }));
  await settle();
  const typed = [LINES[0], 'Second line日', ...LINES.slice(2)];
  expect(lines()).toEqual(typed);
  expect(shown()).toEqual(typed);
});

it('takes over what a keyboard writes without announcing it', async () => {
  const { dom, text, caret, lines, settle } = await open();
  await caret(1);
  dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Unidentified' }));
  // Backspace at the start of the line, say, also changes the one before.
  text(0).data = 'First line, joined';
  await settle();
  expect(lines()[0]).toBe('First line, joined');
});

it('takes over what is typed', async () => {
  const { text, caret, announce, lines, settle } = await open();
  await caret(1);
  announce();
  text(1).data += '!';
  announce('input');
  await settle();
  expect(lines()).toEqual([LINES[0], 'Second line!', ...LINES.slice(2)]);
});

it('takes over an announced change away from the caret', async () => {
  const { text, caret, announce, lines, settle } = await open();
  await caret(0);
  announce();
  text(3).data = 'Corrected';
  await settle();
  expect(lines()[3]).toBe('Corrected');
});

it('tells typing from what follows it in another line', async () => {
  const { text, caret, announce, lines, shown, settle } = await open();
  await caret(0);
  announce();
  text(0).data += '!';
  announce('input');
  await Promise.resolve();
  text(3).data = 'Replaced';
  await settle();
  const typed = ['First line!', ...LINES.slice(1)];
  expect(lines()).toEqual(typed);
  expect(shown()).toEqual(typed);
});

it('takes over a correction in the line with the caret without a sign of input', async () => {
  const { text, caret, lines, settle } = await open();
  await caret(1);
  text(1).data = 'Second lines';
  await settle();
  expect(lines()[1]).toBe('Second lines');
});

it.each(['page', 'shared page'] as const)(
  'pauses editing of a %s when its text keeps being changed back',
  async (kind) => {
    const { editor, dom, text, caret, announce, lines, shown, settle, saves } =
      await open(kind);
    let rounds = 0;
    const replace = () => {
      if (rounds >= 50 || text(2).data === 'Replaced') return;
      rounds += 1;
      text(2).data = 'Replaced';
    };
    const tool = new MutationObserver(replace);
    tool.observe(dom, { childList: true, subtree: true, characterData: true });
    replace();
    await settle();
    expect(rounds).toBeLessThan(6);
    expect(editor.isEditable).toBe(false);
    expect(lines()).toEqual(LINES);
    expect(saves).not.toHaveBeenCalled();

    tool.disconnect();
    fireEvent.click(screen.getByRole('button', { name: 'Continue editing' }));
    await settle();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(shown()).toEqual(LINES);
    await caret(2);
    announce();
    text(2).data += '!';
    await settle();
    expect(lines()[2]).toBe('Third line!');
  }
);
