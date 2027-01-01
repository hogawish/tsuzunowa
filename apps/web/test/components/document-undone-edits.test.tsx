import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { Toaster } from 'sonner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import type { DocumentUpdate, LocalNode } from '@colanode/client/types';
import { type RichTextContent, richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { reportRefused } from '@colanode/ui/lib/unsaved-changes';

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

const content = (text: string): RichTextContent => ({
  type: 'rich_text',
  blocks: {
    one: {
      id: 'one',
      type: 'paragraph',
      parentId: 'page',
      index: 'a0',
      content: [{ type: 'text', text }],
    },
  },
});

/** What someone else makes of the page that is stored. */
const byOther = (state: string, change: (blocks: Blocks) => void) => {
  const doc = new YDoc(state);
  const body = structuredClone(doc.getObject<RichTextContent>());
  change(body.blocks);
  return {
    id: 'by-other',
    documentId: 'page',
    data: encodeState(doc.update(richTextContentSchema, body)!),
  } as DocumentUpdate;
};
type Blocks = RichTextContent['blocks'];

const line = (id: string, index: string, text: string): Blocks[string] => ({
  id,
  type: 'paragraph',
  parentId: 'page',
  index,
  content: [{ type: 'text', text }],
});

const textsOf = (doc: YDoc) =>
  Object.values(doc.getObject<RichTextContent>().blocks)
    .sort((a, b) => (a.index < b.index ? -1 : 1))
    .map((block) => (block.content ?? []).map(({ text }) => text).join(''));

const openEditor = async (more: Blocks = {}) => {
  const saved = new YDoc();
  const withMore = (text: string): RichTextContent => ({
    type: 'rich_text',
    blocks: { ...content(text).blocks, ...more },
  });
  saved.update(richTextContentSchema, withMore('Saved'));
  const state = {
    id: 'page',
    revision: '1',
    state: encodeState(saved.getState()),
  };
  const typed = new YDoc(state.state);
  const update = {
    id: 'refused-update',
    documentId: 'page',
    data: encodeState(
      typed.update(richTextContentSchema, withMore('Saved and refused'))!
    ),
  };
  const executeMutation = vi.fn(async (_: { update: string }) => ({
    success: true,
  }));
  vi.stubGlobal('colanode', { executeMutation });
  const view = (updates: DocumentUpdate[]) => (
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
          node={
            {
              id: 'page',
              rootId: 'space',
              type: 'page',
              name: 'Page',
            } as LocalNode
          }
          state={state}
          updates={updates}
          canEdit
        />
      </WorkspaceContext.Provider>
    </AppContext.Provider>
  );
  const rendered = render(view([update]));
  const editor = await waitFor(() => {
    const element = rendered.container.querySelector<
      HTMLElement & { editor: Editor }
    >('.tiptap');
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  expect(editor.getText()).toContain('Saved and refused');
  vi.useFakeTimers();
  let others: DocumentUpdate[] = [];
  return {
    editor,
    state,
    /** Comes in while the refused edit is still in the list. */
    arrive: (updates: DocumentUpdate[]) => {
      others = updates;
      rendered.rerender(view([...others, update]));
    },
    /** What everyone has once the edits of this editor have reached them. */
    stored: () => {
      const doc = new YDoc(state.state);
      for (const { data } of others) doc.applyUpdate(data);
      for (const [{ update }] of executeMutation.mock.calls)
        doc.applyUpdate(update);
      return textsOf(doc);
    },
    shown: () =>
      editor.state.doc.children
        .map((node) => node.textContent)
        .filter((text) => text !== ''),
    executeMutation,
    type: (text: string) =>
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText(text, 1));
      }),
    /** The worker says so first, and the list of edits follows. */
    undo: async (between?: () => Promise<void>) => {
      act(() =>
        eventBus.publish({
          type: 'document.updates.undone',
          userId: 'actor',
          documentId: 'page',
          updateIds: [update.id],
          mutationIds: [],
        })
      );
      await between?.();
      rendered.rerender(view(others));
    },
  };
};

it('takes a refused edit out of an editor that is open', async () => {
  const { editor, undo } = await openEditor();
  await undo();
  expect(editor.getText().trim()).toBe('Saved');
});

it('saves what is typed afterwards so that it stands by itself', async () => {
  const { editor, state, executeMutation, type, undo } = await openEditor();
  await undo();
  type('New. ');
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(executeMutation).toHaveBeenCalledOnce();
  const server = new YDoc(state.state);
  server.applyUpdate(executeMutation.mock.calls[0]![0].update);
  expect(server.getObject<RichTextContent>().blocks.one!.content).toEqual([
    { type: 'text', text: 'New. Saved' },
  ]);
  expect(editor.getText().trim()).toBe('New. Saved');
});

it('keeps what is being typed while an edit is taken out', async () => {
  const { editor, state, executeMutation, type, undo } = await openEditor();
  type('New. ');
  await undo(async () => {
    // Nothing is saved on top of an edit that is about to go.
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(executeMutation).not.toHaveBeenCalled();
  });
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(editor.getText()).toContain('New. Saved and refused');
  expect(executeMutation).toHaveBeenCalledOnce();
  const server = new YDoc(state.state);
  server.applyUpdate(executeMutation.mock.calls[0]![0].update);
  expect(server.getObject<RichTextContent>().blocks.one!.content).toEqual([
    { type: 'text', text: 'New. Saved and refused' },
  ]);
});

it('keeps what others wrote meanwhile when an edit is taken out while typing', async () => {
  const { editor, state, arrive, type, undo, stored, shown } = await openEditor(
    { two: line('two', 'a1', 'Second'), three: line('three', 'a2', 'Third') }
  );
  type('New. ');
  arrive([
    byOther(state.state, (blocks) => {
      blocks.two = line('two', 'a1', 'Second by other');
      delete blocks.three;
      blocks.four = line('four', 'a3', 'Fourth');
    }),
  ]);
  await undo();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  const all = ['New. Saved and refused', 'Second by other', 'Fourth'];
  expect(stored()).toEqual(all);
  expect(shown()).toEqual(all);
  // The caret stays after what was typed, and typing goes on from there.
  expect(editor.state.selection.from).toBe(6);
  type('Yes. ');
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(stored()).toEqual(['Yes. ' + all[0], all[1], all[2]]);
});

it('keeps what others wrote in the line that is being typed in', async () => {
  const { state, arrive, type, undo, stored, shown } = await openEditor();
  type('New. ');
  arrive([
    byOther(state.state, (blocks) => {
      blocks.one = line('one', 'a0', 'Saved by other');
    }),
  ]);
  await undo();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  const [text] = stored();
  expect(text).toMatch(/^New\. Saved/);
  expect(text).toContain(' by other');
  expect(text).toContain(' and refused');
  expect(text).toHaveLength('New. Saved by other and refused'.length);
  expect(shown()).toEqual([text]);
});

it('does not write an earlier edit of its own a second time', async () => {
  const { arrive, type, undo, stored, shown, executeMutation } =
    await openEditor();
  type('New. ');
  await act(() => vi.advanceTimersByTimeAsync(1000));
  // This one was accepted, and comes back from the server.
  const { update } = executeMutation.mock.calls[0]![0];
  arrive([{ id: 'own', documentId: 'page', data: update } as DocumentUpdate]);
  type('More. ');
  await undo();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(stored()).toEqual(['More. New. Saved and refused']);
  expect(shown()).toEqual(stored());
});

it('leaves a word that is being composed alone until it is finished', async () => {
  const { editor, state, arrive, type, undo, stored, shown, executeMutation } =
    await openEditor({ two: line('two', 'a1', 'Second') });
  type('New. ');
  const composing = vi.spyOn(editor.view, 'composing', 'get');
  composing.mockReturnValue(true);
  arrive([
    byOther(state.state, (blocks) => {
      blocks.two = line('two', 'a1', 'Second by other');
    }),
  ]);
  await undo();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(executeMutation).not.toHaveBeenCalled();
  expect(shown()).toEqual(['New. Saved and refused', 'Second']);

  type('Word. ');
  composing.mockReturnValue(false);
  fireEvent.compositionEnd(editor.view.dom);
  await act(() => vi.advanceTimersByTimeAsync(2000));
  const all = ['Word. New. Saved and refused', 'Second by other'];
  expect(stored()).toEqual(all);
  expect(shown()).toEqual(all);
});

it('does not drop what is being typed when undo is pressed meanwhile', async () => {
  const { editor, type, undo } = await openEditor();
  type('New. ');
  await undo(async () => {
    await act(async () => {
      fireEvent.keyDown(editor.view.dom, { key: 'z', ctrlKey: true });
    });
    expect(editor.getText()).toContain('New. Saved and refused');
  });
});

it('leaves the notice open when its text is copied', async () => {
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  const executeMutation = vi.fn(async () => ({ success: true }));
  vi.stubGlobal('colanode', { executeMutation });
  render(<Toaster />);
  act(() =>
    reportRefused('actor', [
      {
        id: 'kept',
        change: {
          type: 'document.update',
          node: { id: 'page', type: 'page', name: 'Page' } as LocalNode,
          before: content('Saved'),
          after: content('Written by hand'),
        },
      },
    ])
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Copy text' }));
  expect(writeText).toHaveBeenCalledWith('Page\nWritten by hand');
  await screen.findByText('Text copied.');
  expect(
    screen
      .getByRole('button', { name: 'Try again' })
      .closest('[data-sonner-toast]')
  ).toHaveAttribute('data-removed', 'false');
  expect(executeMutation).not.toHaveBeenCalled();

  const message = screen.getByText(/The change to the page “Page”/);
  fireEvent.click(
    message
      .closest('[data-sonner-toast]')!
      .querySelector('[data-close-button]')!
  );
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'undone.changes.clear',
      userId: 'actor',
      ids: ['kept'],
    })
  );
});
