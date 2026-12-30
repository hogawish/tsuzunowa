import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import type { DocumentUpdate, LocalNode } from '@colanode/client/types';
import { type RichTextContent, richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { alignBlock } from '@colanode/ui/lib/block-align';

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
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

const content = (mine: string, theirs: string): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(
    [mine, theirs].map((text, index) => [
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
});

const open = async ({ empty = false } = {}) => {
  const server = new YDoc();
  if (!empty) server.update(richTextContentSchema, content('Mine', 'Theirs'));
  const state = empty
    ? null
    : { id: 'page', revision: '1', state: encodeState(server.getState()) };
  const updates: DocumentUpdate[] = [];
  const receive = (data: string) => {
    // Like the client, which keeps no change that leaves an invalid document.
    const next = new YDoc(server.getState());
    next.applyUpdate(data);
    if (!richTextContentSchema.safeParse(next.getObject()).success) return;
    server.applyUpdate(data);
    updates.push({
      id: `update${updates.length}`,
      documentId: 'page',
      data,
    } as DocumentUpdate);
  };
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async ({ update }: { update: string }) => {
      receive(update);
      return { success: true };
    }),
  });
  const view = () => (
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
          state={state}
          updates={[...updates]}
          canEdit
        />
      </WorkspaceContext.Provider>
    </AppContext.Provider>
  );
  const rendered = render(view());
  const editor = await waitFor(() => {
    const element = rendered.container.querySelector<
      HTMLElement & { editor: Editor }
    >('.tiptap');
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  vi.useFakeTimers();
  return {
    type: (text: string) =>
      act(() => editor.view.dispatch(editor.state.tr.insertText(text, 1))),
    erase: (length: number) =>
      act(() => editor.view.dispatch(editor.state.tr.delete(1, 1 + length))),
    align: (alignment: 'left' | 'center' | 'right') =>
      act(() => void alignBlock(editor, 'block0', alignment)),
    alignment: () => editor.state.doc.firstChild!.attrs.textAlign,
    press: (key: string) =>
      act(async () => {
        fireEvent.keyDown(editor.view.dom, { key, ctrlKey: true });
      }),
    /** Undo or redo in the menu of the browser. Tells whether it is stopped. */
    choose: async (inputType: 'historyUndo' | 'historyRedo', box?: Element) => {
      if (box) editor.view.dom.append(box);
      const event = new InputEvent('beforeinput', {
        inputType,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        (box ?? editor.view.dom).dispatchEvent(event);
        box?.remove();
      });
      return event.defaultPrevented;
    },
    wait: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
    /** Someone else writes in the second block, or in another one. */
    other: (text: string, block = 'block1') => {
      const doc = new YDoc(server.getState());
      const now = doc.getObject<RichTextContent>();
      now.blocks[block]!.content = [{ type: 'text', text }];
      receive(encodeState(doc.update(richTextContentSchema, now)!));
      rendered.rerender(view());
    },
    /** Someone else writes a line below. */
    otherLine: (text: string) => {
      const doc = new YDoc(server.getState());
      const now = doc.getObject<RichTextContent>();
      Object.assign(now.blocks, {
        block1: { ...content('', text).blocks.block1!, index: 'z1' },
      });
      receive(encodeState(doc.update(richTextContentSchema, now)!));
      rendered.rerender(view());
    },
    arrive: () => rendered.rerender(view()),
    lines: () =>
      editor.getJSON().content!.map((block) => block.content?.[0]?.text ?? ''),
    saved: () =>
      Object.values(server.getObject<RichTextContent>().blocks)
        .slice(0, 2)
        .map((block) => block.content?.[0]?.text ?? ''),
  };
};

it('takes back what was typed a moment ago, and brings it back', async () => {
  const { type, press, wait, lines, saved } = await open();
  type('New. ');
  await wait(50);
  await press('z');
  expect(lines().slice(0, 2)).toEqual(['Mine', 'Theirs']);
  await press('y');
  expect(lines()[0]).toBe('New. Mine');
  await wait(2000);
  expect(saved()).toEqual(['New. Mine', 'Theirs']);
  await press('z');
  await wait(2000);
  expect(saved()).toEqual(['Mine', 'Theirs']);
});

it('takes back only the last edit when an earlier one was just saved', async () => {
  const { type, erase, press, wait, lines } = await open();
  type('New. ');
  await wait(550);
  erase(5);
  await wait(50);
  await press('z');
  expect(lines()[0]).toBe('New. Mine');
  await press('z');
  expect(lines()[0]).toBe('Mine');
});

it('takes back an alignment by itself, between edits made at once', async () => {
  const { type, align, alignment, press, lines } = await open();
  type('New. ');
  align('center');
  align('right');
  type('More. ');
  await press('z');
  expect([lines()[0], alignment()]).toEqual(['New. Mine', 'right']);
  await press('z');
  expect([lines()[0], alignment()]).toEqual(['New. Mine', 'center']);
  await press('z');
  expect([lines()[0], alignment()]).toEqual(['New. Mine', null]);
  await press('z');
  expect([lines()[0], alignment()]).toEqual(['Mine', null]);
  await press('y');
  await press('y');
  expect([lines()[0], alignment()]).toEqual(['New. Mine', 'center']);
});

it('keeps what someone else wrote meanwhile', async () => {
  const { type, press, wait, other, arrive, lines, saved } = await open();
  type('New. ');
  other('Theirs, longer');
  await press('z');
  arrive();
  expect(lines().slice(0, 2)).toEqual(['Mine', 'Theirs, longer']);
  await wait(2000);
  expect(saved()).toEqual(['Mine', 'Theirs, longer']);
  await press('z');
  expect(lines().slice(0, 2)).toEqual(['Mine', 'Theirs, longer']);
});

it('undoes and redoes from the menu of the browser as with the keys', async () => {
  const { type, choose, wait, other, lines, saved } = await open();
  type('New. ');
  await wait(2000);
  other('Theirs, longer');
  expect(await choose('historyUndo')).toBe(true);
  await wait(2000);
  expect(lines().slice(0, 2)).toEqual(['Mine', 'Theirs, longer']);
  expect(saved()).toEqual(['Mine', 'Theirs, longer']);
  expect(await choose('historyRedo')).toBe(true);
  await wait(2000);
  expect(saved()).toEqual(['New. Mine', 'Theirs, longer']);
});

it('leaves undo in a box of the page to the browser', async () => {
  const { type, choose, wait, lines } = await open();
  type('New. ');
  await wait(2000);
  expect(await choose('historyUndo', document.createElement('input'))).toBe(
    false
  );
  await wait(2000);
  expect(lines()[0]).toBe('New. Mine');
});

it.each(['key', 'menu'])(
  'loses no text of others in the same paragraph to an undo (%s)',
  async (way) => {
    const { type, press, choose, wait, other, lines, saved } = await open();
    type('New. ');
    await wait(2000);
    other('New. Mine and theirs', 'block0');
    await wait(2000);
    if (way === 'key') await press('z');
    else expect(await choose('historyUndo')).toBe(true);
    await wait(2000);
    expect(lines()[0]).toContain('Mine and theirs');
    expect(saved()[0]).toContain('Mine and theirs');
  }
);

it('does not lose what was just typed to a redo', async () => {
  const { type, press, wait, lines } = await open();
  type('One ');
  await wait(1000);
  await press('z');
  type('Two ');
  await press('y');
  expect(lines()[0]).toBe('Two Mine');
});

it('changes nothing on a page that was only opened', async () => {
  const { press, wait, lines, saved } = await open();
  await press('z');
  await wait(1000);
  expect(lines().slice(0, 2)).toEqual(['Mine', 'Theirs']);
  expect(saved()).toEqual(['Mine', 'Theirs']);
});

it('saves the undo and the redo of the first text on an empty page', async () => {
  const { type, press, wait, arrive, lines, saved } = await open({
    empty: true,
  });
  type('plain');
  await wait(1500);
  expect(saved()).toEqual(['plain']);
  await press('z');
  await wait(2000);
  expect(lines()).toEqual(['']);
  expect(saved()).toEqual([]);
  arrive();
  expect(lines()).toEqual(['']);
  await press('y');
  await wait(2000);
  arrive();
  expect(lines()[0]).toBe('plain');
  expect(saved()).toEqual(['plain']);
});

it('saves the undo of first text that was not saved yet', async () => {
  const { type, press, wait, lines, saved } = await open({ empty: true });
  type('plain');
  await wait(50);
  await press('z');
  await wait(2000);
  expect(lines()).toEqual(['']);
  expect(saved()).toEqual([]);
  type('next');
  await wait(1500);
  expect(saved()).toEqual(['next']);
});

it('keeps what someone else added to a page that was empty', async () => {
  const { type, press, wait, otherLine, lines, saved } = await open({
    empty: true,
  });
  type('mine');
  await wait(1500);
  otherLine('theirs');
  await press('z');
  await wait(2000);
  expect(lines()[0]).toBe('theirs');
  expect(saved()).toEqual(['theirs']);
});
