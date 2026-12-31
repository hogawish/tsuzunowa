import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from '@testing-library/react';
import { TextSelection } from '@tiptap/pm/state';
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
  const saves = vi.fn(async (_: { update?: string }) => ({ success: true }));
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
    /** What others see, and this person after loading the page again. */
    saved: () => {
      const server = new YDoc(encodeState(doc.getState()));
      for (const [{ update }] of saves.mock.calls)
        if (update) server.applyUpdate(update);
      return Object.values(server.getObject<RichTextContent>().blocks)
        .sort((a, b) => (a.index < b.index ? -1 : 1))
        .map((block) => block.content?.map(({ text }) => text).join('') ?? '')
        .filter((text) => text !== '');
    },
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
  text(3).data = 'Replaced';
  await settle();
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

/** Changes a word back each time the editor draws it, as some extensions do. */
const insist = (dom: HTMLElement, word: string, by: string) => {
  let rounds = 0;
  const replace = () => {
    const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
    while (rounds < 200 && walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (!text.data.includes(word)) continue;
      rounds += 1;
      const [before, after] = [text.data.split(word)[0]!, by];
      const mark = document.createElement('font');
      mark.textContent = after;
      const rest = text.splitText(before.length);
      rest.data = rest.data.slice(word.length);
      rest.before(mark);
    }
  };
  const tool = new MutationObserver(replace);
  tool.observe(dom, { childList: true, subtree: true, characterData: true });
  replace();
  return { rounds: () => rounds };
};

it.each(['page', 'shared page'] as const)(
  'keeps a %s open for typing when its text keeps being changed back',
  async (kind) => {
    const { editor, dom, caret, lines, shown, settle, saves } =
      await open(kind);
    const tool = insist(dom, 'Third', 'Replaced');
    await settle();
    expect(tool.rounds()).toBeLessThan(10);
    expect(editor.isEditable).toBe(true);
    expect(lines()).toEqual(LINES);
    expect(saves).not.toHaveBeenCalled();
    // What the tool shows is left to it.
    expect(shown()[2]).toBe('Replaced line');

    await caret(2);
    for (const data of ['!', '?']) {
      const typed = new InputEvent('beforeinput', {
        inputType: 'insertText',
        data,
        bubbles: true,
        cancelable: true,
      });
      dom.dispatchEvent(typed);
      // The browser would write it into the text of the tool.
      expect(typed.defaultPrevented).toBe(true);
      await settle();
    }
    expect(lines()).toEqual([...LINES.slice(0, 2), 'Third line!?', LINES[3]]);
    expect(shown()[2]).toBe('Replaced line!?');
    expect(tool.rounds()).toBeLessThan(40);
  }
);

it('takes what is composed over text that keeps being changed back', async () => {
  const { dom, caret, lines, settle } = await open();
  insist(dom, 'Third', 'Replaced');
  await settle();
  await caret(2);
  const compose = (type: string, data: string) =>
    dom.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
  compose('compositionstart', '');
  for (const data of ['に', '日']) {
    compose('compositionupdate', data);
    dom.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertCompositionText',
        data,
        bubbles: true,
      })
    );
    const walker = document.createTreeWalker(
      dom.querySelectorAll('p')[2]!,
      NodeFilter.SHOW_TEXT
    );
    let last: Text | null = null;
    while (walker.nextNode()) last = walker.currentNode as Text;
    last!.data = ` line${data}`;
    await settle();
  }
  compose('compositionend', '日');
  await settle();
  expect(lines()).toEqual([...LINES.slice(0, 2), 'Third line日', LINES[3]]);
});

it.each(['Second line', 'S'])(
  'keeps what is typed in the line "%s" that was taken apart',
  async (line) => {
    const { editor, dom, caret, lines, settle } = await open();
    insist(dom, 'Third', 'Replaced');
    await settle();
    const before = editor.state.doc.child(0).nodeSize + 1;
    await act(async () => {
      editor.view.dispatch(
        editor.state.tr.insertText(line, before, before + LINES[1]!.length)
      );
    });
    // The same text, but no longer where the editor put it.
    const takeApart = () => {
      const drawn = dom.querySelectorAll('p')[1]!;
      const text = drawn.firstChild as Text;
      if (text.nodeType !== 3 || !text.data) return;
      const word = document.createElement('span');
      word.textContent = text.data;
      text.data = '';
      text.after(word);
    };
    await caret(1);
    for (const data of ['a', 'b', 'c']) {
      takeApart();
      await settle();
      dom.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data,
          bubbles: true,
          cancelable: true,
        })
      );
      await settle();
    }
    expect(editor.isEditable).toBe(true);
    expect(lines()[1]).toBe(`${line}abc`);
  }
);

it('takes what a tool writes for the person right after a letter', async () => {
  const { caret, text, announce, lines, settle } = await open();
  await caret(1);
  announce();
  text(1).data = 'Second line;';
  announce('input');
  await settle();
  // Without an announcement, but the browser tells that there was input.
  text(1).data = 'Second line; signed';
  announce('input');
  await settle();
  expect(lines()[1]).toBe('Second line; signed');
  // What follows without any sign is not by the person.
  text(3).data = 'Replaced';
  await settle();
  expect(lines()[3]).toBe(LINES[3]);
});

it.each([
  ['page', 'key'],
  ['page', 'menu'],
  ['shared page', 'key'],
] as const)(
  'undoes and redoes in a %s with the %s while its text keeps being changed back',
  async (kind, way) => {
    const { dom, caret, text, lines, shown, settle } = await open(kind);
    insist(dom, 'Third', 'Replaced');
    await settle();
    await caret(2);
    const input = (inputType: string, data: string | null = null) =>
      act(async () => {
        dom.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType,
            data,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    const step = async (name: 'Undo' | 'Redo') => {
      if (way === 'menu') await input(`history${name}`);
      else
        await act(async () => {
          fireEvent.keyDown(dom, {
            key: name === 'Undo' ? 'z' : 'y',
            ctrlKey: true,
          });
        });
      await settle();
    };
    await input('insertText', '!');
    await settle();
    const typed = [...LINES.slice(0, 2), 'Third line!', LINES[3]];
    expect(lines()).toEqual(typed);
    await step('Undo');
    expect(lines()).toEqual(LINES);
    expect(shown()[2]).toBe('Replaced line');
    await step('Redo');
    expect(lines()).toEqual(typed);
    expect(shown()[2]).toBe('Replaced line!');
    // An undo is no reason to take over what something else writes next.
    text(3).data = 'Replaced';
    await settle();
    expect(lines()).toEqual(typed);
  }
);

const afterSaving = () =>
  act(() => new Promise((done) => setTimeout(done, 700)));

const KEYS: [string, KeyboardEventInit?][] = [
  ['End'],
  ['Home'],
  ['ArrowLeft'],
  ['PageDown'],
  ['Escape'],
  ['F2'],
  ['Zenkaku'],
  ['Shift'],
  ['Control'],
  ['CapsLock'],
  ['c', { ctrlKey: true }],
  ['a', { metaKey: true }],
];
it.each(KEYS)(
  'takes over nothing beside the caret after %s, which writes nothing',
  async (key, init) => {
    const { dom, text, caret, lines, shown, settle } = await open();
    await caret(1);
    dom.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, ...init })
    );
    text(0).data = 'Replaced';
    await settle();
    text(2).data = 'Replaced';
    await settle();
    expect(lines()).toEqual(LINES);
    expect(shown()).toEqual(LINES);
  }
);

it('takes over nothing after a key or an input that the editor dealt with', async () => {
  const { editor, dom, text, caret, lines, settle } = await open();
  await caret(1);
  const enter = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
  });
  act(() => void dom.dispatchEvent(enter));
  expect(enter.defaultPrevented).toBe(true);
  expect(editor.state.doc.child(2).textContent).toBe('');
  text(0).data = 'Replaced';
  await settle();
  expect(lines()[0]).toBe(LINES[0]);
  const undo = new InputEvent('beforeinput', {
    inputType: 'historyUndo',
    bubbles: true,
    cancelable: true,
  });
  await act(async () => void dom.dispatchEvent(undo));
  expect(undo.defaultPrevented).toBe(true);
  text(0).data = 'Replaced';
  await settle();
  expect(lines()[0]).toBe(LINES[0]);
});

it.each([
  ['a letter', { key: 'a' }],
  ['a letter with AltGr', { key: '@', ctrlKey: true, altKey: true }],
  ['Backspace', { key: 'Backspace' }],
  ['Delete', { key: 'Delete' }],
  ['a key of an input method', { key: 'Process', keyCode: 229 }],
  ['a key without a name', { key: '' }],
])('still takes over what %s writes without announcing it', async (_, init) => {
  const { dom, text, caret, lines, settle } = await open();
  await caret(1);
  dom.dispatchEvent(new KeyboardEvent('keydown', init));
  text(0).data = 'First line, joined';
  await settle();
  expect(lines()[0]).toBe('First line, joined');
});

it('refuses in the line with the caret what it refused there before', async () => {
  const { text, caret, lines, shown, settle } = await open();
  text(1).data = 'Second LINE';
  await settle();
  await caret(1);
  text(1).data = 'Second LINE';
  await settle();
  expect(lines()).toEqual(LINES);
  expect(shown()).toEqual(LINES);
});

it('ends a tool that only wraps a word, over and over', async () => {
  const { dom, caret, lines, saved, settle } = await open();
  let rounds = 0;
  const wrap = () => {
    const walker = document.createTreeWalker(dom, NodeFilter.SHOW_TEXT);
    while (rounds < 500 && walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (!text.data.includes('Third') || text.parentElement!.closest('mark'))
        continue;
      rounds++;
      const mark = document.createElement('mark');
      text.splitText('Third'.length);
      text.before(mark);
      mark.append(text);
    }
  };
  new MutationObserver(wrap).observe(dom, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  wrap();
  await settle();
  expect(rounds).toBeLessThan(50);
  await caret(2);
  dom.dispatchEvent(
    new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '!',
      bubbles: true,
      cancelable: true,
    })
  );
  await afterSaving();
  const typed = [...LINES.slice(0, 2), 'Third line!', LINES[3]];
  expect(lines()).toEqual(typed);
  expect(saved()).toEqual(typed);
  expect(rounds).toBeLessThan(100);
});

/** With tools that keep the second and the last line in pieces. */
const openInPieces = async () => {
  const page = await open();
  const { editor, dom, caret, settle } = page;
  insist(dom, 'Fourth', 'Replaced');
  insist(dom, 'Second', 'Changed');
  await settle();
  return {
    ...page,
    type: async (line: number, data: string) => {
      await caret(line);
      await act(async () => {
        dom.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType: 'insertText',
            data,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    },
    step: (name: 'undo' | 'redo', way: string) =>
      act(async () => {
        if (way === 'key')
          fireEvent.keyDown(dom, {
            key: name === 'undo' ? 'z' : 'y',
            ctrlKey: true,
          });
        else
          dom.dispatchEvent(
            new InputEvent('beforeinput', {
              inputType: name === 'undo' ? 'historyUndo' : 'historyRedo',
              bubbles: true,
              cancelable: true,
            })
          );
      }),
    edit: (change: (editor: Editor) => void) => act(async () => change(editor)),
  };
};

it.each(['key', 'menu'])(
  'saves an undo and a redo (%s) and what follows while other lines are in pieces',
  async (way) => {
    const { type, step, lines, saved } = await openInPieces();
    await type(0, ' one');
    await afterSaving();
    await step('undo', way);
    expect(lines()).toEqual(LINES);
    await afterSaving();
    expect(saved()).toEqual(LINES);
    await type(1, ' last');
    await afterSaving();
    const typed = [LINES[0], 'Second line last', ...LINES.slice(2)];
    expect(lines()).toEqual(typed);
    expect(saved()).toEqual(typed);
    await step('undo', way);
    await afterSaving();
    expect(saved()).toEqual(LINES);
    await step('redo', way);
    await afterSaving();
    await type(3, '!');
    await afterSaving();
    const after = [...typed.slice(0, 3), 'Fourth line!'];
    expect(lines()).toEqual(after);
    expect(saved()).toEqual(after);
  }
);

it('saves an undo that could not be drawn', async () => {
  const { editor, type, step, saved } = await openInPieces();
  await type(0, ' one');
  await afterSaving();
  vi.spyOn(editor.view, 'updateState').mockImplementationOnce(() => {
    throw new Error('Not drawn');
  });
  const noted = vi.fn((event: Event) => event.preventDefault());
  window.addEventListener('error', noted, { once: true });
  await step('undo', 'key');
  expect(noted).toHaveBeenCalled();
  await afterSaving();
  expect(saved()).toEqual(LINES);
});

const endOf = ({ state }: Editor, line: number) => {
  let end = 0;
  state.doc.forEach((node, offset, index) => {
    if (index === line) end = offset + node.nodeSize - 1;
  });
  return end;
};
const paste = ({ view }: Editor, html: string) =>
  view.pasteHTML(html, new Event('paste') as ClipboardEvent);
const others: [string, (editor: Editor) => void, string[]][] = [
  [
    'a paste over all of it',
    (editor) => {
      editor.commands.selectAll();
      paste(editor, '<p>New</p><p>Second line</p><p>Fourth line</p>');
    },
    ['New', 'Second line', 'Fourth line'],
  ],
  [
    'a paste of lines',
    (editor) => {
      editor.commands.setTextSelection(endOf(editor, 0));
      paste(editor, '<p>, more</p><p>New</p>');
    },
    ['First line, more', 'New', ...LINES.slice(1)],
  ],
  [
    'a dragged line',
    ({ view }) => {
      const { tr, doc } = view.state;
      const [first, second] = [doc.child(0), doc.child(1)];
      tr.delete(first.nodeSize, first.nodeSize + second.nodeSize);
      tr.insert(tr.doc.content.size, second);
      const end = tr.doc.content.size - 1;
      view.dispatch(
        tr.setSelection(TextSelection.create(tr.doc, end - 3, end))
      );
    },
    [LINES[0]!, LINES[2]!, LINES[3]!, LINES[1]!],
  ],
  [
    'joined lines',
    (editor) => {
      editor.commands.setTextSelection(endOf(editor, 1) + 2);
      editor.commands.joinBackward();
    },
    [LINES[0]!, 'Second lineThird line', LINES[3]!],
  ],
  [
    'a split line',
    (editor) => {
      editor.commands.setTextSelection(endOf(editor, 1) - 4);
      editor.commands.splitBlock();
    },
    [LINES[0]!, 'Second ', 'line', ...LINES.slice(2)],
  ],
  [
    'an edit that puts the caret into another line',
    ({ view }) => {
      const tr = view.state.tr.insertText('New ', 1);
      view.dispatch(tr.setSelection(TextSelection.atEnd(tr.doc)));
    },
    ['New First line', ...LINES.slice(1)],
  ],
];
it.each(others)(
  'saves %s and what follows while lines are in pieces',
  async (_, change, after) => {
    const { editor, type, edit, saved, settle } = await openInPieces();
    const texts = () => {
      const all: string[] = [];
      editor.state.doc.forEach((node) => void all.push(node.textContent));
      return all.filter((text) => text !== '');
    };
    await type(3, '');
    await edit(change);
    await settle();
    expect(texts()).toEqual(after);
    await type(0, '!');
    await afterSaving();
    const typed = [`${after[0]}!`, ...after.slice(1)];
    expect(texts()).toEqual(typed);
    expect(saved()).toEqual(typed);
  }
);
