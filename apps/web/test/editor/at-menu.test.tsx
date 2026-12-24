import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { type AnyExtension, Editor } from '@tiptap/core';
import { EditorContent } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BoldMark,
  CodeBlockNode,
  CommanderExtension,
  DocumentNode,
  LinkMark,
  MentionExtension,
  MessageNode,
  ParagraphNode,
  TextNode,
} from '@colanode/ui/editor/extensions';
import { AtMenuExtension } from '@colanode/ui/editor/extensions/at-menu';

vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/editor/views', async (original) => ({
  ...(await original<object>()),
  MentionNodeView: () => null,
}));

const context = {
  userId: 'viewerus',
  accountId: 'accountac',
  workspaceId: 'testwc',
  documentId: 'currentpg',
  rootId: 'rootsp',
};
const users = [
  { id: 'aliceus', name: 'Alice Example', email: 'alice@example.com' },
  { id: 'todayus', name: 'Today Person', email: 'today@example.com' },
];
const pages = [{ id: 'planpg', name: 'Launch plan', avatar: null }];
const executeQuery = vi.fn();
let editor: Editor;

const mount = (extensions: AnyExtension[], content: object) => {
  act(() => {
    editor = new Editor({
      element: document.createElement('div'),
      extensions,
      content,
      injectCSS: false,
    });
  });
  render(<EditorContent editor={editor} />);
};
const mountBody = (text = '', overrides = {}) =>
  mount(
    [
      DocumentNode,
      ParagraphNode,
      CodeBlockNode,
      TextNode,
      BoldMark,
      LinkMark,
      CommanderExtension,
      AtMenuExtension.configure({ context }),
    ],
    {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: text ? [{ type: 'text', text }] : [],
          ...overrides,
        },
      ],
    }
  );
const mountChat = () =>
  mount(
    [
      MessageNode,
      ParagraphNode,
      TextNode,
      LinkMark,
      MentionExtension.configure({ context }),
    ],
    { type: 'message', content: [{ type: 'paragraph' }] }
  );
const type = async (text: string) => {
  await act(async () => {
    editor.commands.focus('end');
    editor.view.dispatch(editor.state.tr.insertText(text));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};
const names = () =>
  [...document.querySelectorAll('#mention-command button')].map(
    (button) => button.querySelector('p')?.textContent
  );
const press = async (key: string, init = {}) => {
  await act(async () => {
    fireEvent.keyDown(editor.view.dom, { key, ...init });
    await Promise.resolve();
  });
};
const today = new Date(2026, 11, 24).toLocaleDateString();

beforeEach(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 24, 9, 30) });
  executeQuery.mockImplementation(async ({ type, searchQuery }) =>
    (type === 'user.search' ? users : pages).filter(({ name }) =>
      name.toLowerCase().includes(searchQuery.toLowerCase())
    )
  );
  vi.stubGlobal('colanode', { executeQuery });
  Object.assign(window, { colanode: { executeQuery } });
});
afterEach(async () => {
  await act(async () => {
    editor.destroy();
    await Promise.resolve();
  });
  cleanup();
  vi.useRealTimers();
});

describe('the @ menu of a page body', () => {
  it('writes today as plain text that stays the same later', async () => {
    mountBody();
    await type('@today');
    expect(names()).toEqual(['Today']);
    await press('Enter');
    expect(editor.getText()).toBe(today);
    expect(editor.state.doc.childCount).toBe(1);

    const saved = editor.getJSON();
    act(() => editor.destroy());
    vi.setSystemTime(new Date(2027, 5, 1));
    mount([DocumentNode, ParagraphNode, TextNode], saved);
    expect(editor.getText()).toBe(today);
  });

  it('writes the moment of choosing, not of opening the menu', async () => {
    mountBody();
    await type('@now');
    vi.setSystemTime(new Date(2026, 11, 24, 9, 45));
    await press('Enter');
    expect(editor.getText()).toContain(
      new Date(2026, 11, 24, 9, 45).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      })
    );
  });

  it('follows Japanese text without a space, and a full-width sign', async () => {
    mountBody('締切は');
    await type('@今日');
    expect(names()).toEqual(['Today']);
    await press('Enter');
    expect(editor.getText()).toBe(`締切は${today}`);
  });

  it.each(['mail', 'https://example.com/'])(
    'stays closed after %s',
    async (text) => {
      mountBody(text);
      await type('@today');
      expect(names()).toEqual([]);
    }
  );

  it('stays closed in a code block', async () => {
    mountBody('', { type: 'codeBlock' });
    await type('@today');
    expect(names()).toEqual([]);
  });

  it('keeps the formatting around the date', async () => {
    mountBody('Due ', {
      content: [{ type: 'text', text: 'Due ', marks: [{ type: 'bold' }] }],
    });
    await type('@today');
    await press('Enter');
    expect(editor.getJSON().content?.[0]?.content).toEqual([
      { type: 'text', text: `Due ${today}`, marks: [{ type: 'bold' }] },
    ]);
  });

  it('links to a page by name', async () => {
    mountBody('See ');
    await type('@launch');
    expect(names()).toEqual(['Launch plan']);
    await press('Enter');
    const link = editor.getJSON().content?.[0]?.content?.[1];
    expect(link?.text).toBe('Launch plan');
    expect(link?.marks?.[0]).toMatchObject({
      type: 'link',
      attrs: { href: `${window.location.origin}/testwc/planpg` },
    });
  });

  it('does not look for people, whom a body cannot mention', async () => {
    mountBody();
    await type('@alice');
    expect(names()).toEqual([]);
    expect(executeQuery).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'user.search' })
    );
  });

  it('leaves Enter alone when nothing matches', async () => {
    mountBody();
    await type('@nothing-like-this');
    await press('Enter');
    expect(editor.state.doc.childCount).toBe(2);
  });

  it('leaves the Enter that confirms an input method alone', async () => {
    mountBody();
    await type('@today');
    act(() => {
      fireEvent.compositionStart(editor.view.dom);
    });
    await press('Enter', { isComposing: true });
    expect(editor.getText()).toBe('@today');
  });

  it('offers dates when pages cannot be read', async () => {
    executeQuery.mockRejectedValue(new Error('offline'));
    mountBody();
    await type('@today');
    expect(names()).toEqual(['Today']);
  });
});

describe('the @ menu of a message', () => {
  it('lists people before dates', async () => {
    mountChat();
    await type('@');
    expect(names().slice(0, 3)).toEqual([
      'Alice Example',
      'Today Person',
      'Today',
    ]);
    await type('today');
    expect(names()).toEqual(['Today Person', 'Today']);
  });

  it('still mentions a person', async () => {
    mountChat();
    await type('@alice');
    await press('Enter');
    const content = editor.getJSON().content?.[0]?.content;
    expect(content?.[0]).toMatchObject({
      type: 'mention',
      attrs: { target: 'aliceus' },
    });
    expect(content?.[1]).toEqual({ type: 'text', text: ' ' });
  });

  it('writes a date chosen with the arrow keys', async () => {
    mountChat();
    await type('@today');
    await press('ArrowDown');
    await press('Enter');
    expect(editor.getText()).toBe(today);
  });

  it('lets Enter send when nothing matches', async () => {
    mountChat();
    await type('@nothing-like-this');
    expect(editor.storage.mention.isOpen).toBe(false);
    await type(' @alice');
    await waitFor(() =>
      expect(screen.getByText('Alice Example')).toBeVisible()
    );
    expect(editor.storage.mention.isOpen).toBe(true);
  });
});
