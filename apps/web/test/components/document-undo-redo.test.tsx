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

const open = async () => {
  const server = new YDoc();
  server.update(richTextContentSchema, content('Mine', 'Theirs'));
  const state = {
    id: 'page',
    revision: '1',
    state: encodeState(server.getState()),
  };
  const updates: DocumentUpdate[] = [];
  const receive = (data: string) => {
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
    press: (key: string) =>
      act(async () => {
        fireEvent.keyDown(editor.view.dom, { key, ctrlKey: true });
      }),
    wait: (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms)),
    /** Someone else writes in the second block. */
    other: (text: string) => {
      const doc = new YDoc(server.getState());
      const now = doc.getObject<RichTextContent>();
      now.blocks.block1!.content = [{ type: 'text', text }];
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
