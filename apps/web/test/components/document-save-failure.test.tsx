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
import { Toaster } from '@colanode/ui/components/ui/sonner';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useBodyNotSaved } from '@colanode/ui/lib/body-saves';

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

type Answer = 'ok' | 'throw' | string;
let pages = 0;

const Status = ({ id }: { id: string }) =>
  useBodyNotSaved('actor', id) ? <p>not saved</p> : null;

/** A page whose edits are stored, or not, as `answer` says. */
const setup = async () => {
  // Unsaved edits outlive an editor, so every test has a page of its own.
  const id = `page${++pages}`;
  const device = new YDoc();
  device.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: {
      line: {
        id: 'line',
        type: 'paragraph',
        parentId: id,
        index: 'a0',
        content: [{ type: 'text', text: 'Before' }],
      },
    },
  });
  const now: { answer: Answer } = { answer: 'ok' };
  const executeMutation = vi.fn(async ({ update }: { update: string }) => {
    if (now.answer === 'throw') throw new Error('no answer');
    if (now.answer !== 'ok')
      return { success: false, error: { code: now.answer, message: '' } };
    device.applyUpdate(update);
    return { success: true, output: { success: true } };
  });
  vi.stubGlobal('colanode', { executeMutation });

  const show = async () => {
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
            node={{ id, rootId: 'space', type: 'page' } as LocalNode}
            state={{
              id,
              revision: '1',
              state: encodeState(device.getState()),
            }}
            updates={[]}
            canEdit
          />
          <Status id={id} />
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
    return {
      editor,
      close: rendered.unmount,
      /** Someone else adds a line, and the page gets it. */
      addByOther: (text: string) => {
        const body = device.getObject<RichTextContent>();
        const other = new YDoc(device.getState());
        const change = other.update(richTextContentSchema, {
          ...body,
          blocks: {
            ...body.blocks,
            other: {
              id: 'other',
              type: 'paragraph',
              parentId: id,
              index: 'a5',
              content: [{ type: 'text', text }],
            },
          },
        });
        device.applyUpdate(change!);
        rendered.rerender(view());
      },
      text: () => editor.getText(),
      type: (text: string) =>
        act(() => editor.view.dispatch(editor.state.tr.insertText(text, 1))),
      shown: () => editor.getJSON().content![0]!.content?.[0]?.text,
    };
  };
  render(<Toaster />);
  return {
    now,
    show,
    executeMutation,
    savedByOther: () =>
      device.getObject<RichTextContent>().blocks.other?.content?.[0]?.text,
    saved: () =>
      Object.values(device.getObject<RichTextContent>().blocks)[0]!.content![0]!
        .text,
  };
};
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const notices = () => document.querySelectorAll('[data-sonner-toast]').length;
const mayLeave = () =>
  window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

it('makes up for a save that failed once without a word', async () => {
  const { now, show, saved, executeMutation } = await setup();
  const { type } = await show();
  vi.useFakeTimers();
  now.answer = 'document_update_failed';
  type('New. ');
  await wait(600);
  expect(executeMutation).toHaveBeenCalledTimes(1);
  expect(mayLeave()).toBe(false);
  now.answer = 'ok';
  await wait(1100);
  expect(saved()).toBe('New. Before');
  expect(notices()).toBe(0);
  expect(mayLeave()).toBe(true);
});

it.each(['document_update_failed', 'unknown', 'throw'])(
  'keeps the text, says so once and saves it all later (%s)',
  async (answer) => {
    const { now, show, saved, executeMutation } = await setup();
    const { type, shown } = await show();
    vi.useFakeTimers();
    now.answer = answer;
    type('One ');
    await wait(5000);
    expect(notices()).toBe(1);
    screen.getByText('Your latest changes are not saved yet.');
    screen.getByText('not saved');
    type('Two ');
    await wait(120_000);
    expect(notices()).toBe(1);
    expect(shown()).toBe('Two One Before');
    // Every minute at most, and not without end in a short time.
    expect(executeMutation.mock.calls.length).toBeLessThan(12);

    now.answer = 'ok';
    await wait(61_000);
    expect(saved()).toBe('Two One Before');
    expect(shown()).toBe('Two One Before');
    await wait(1000);
    expect(screen.queryByText('not saved')).toBeNull();
    expect(
      screen.queryByText('Your latest changes are not saved yet.')
    ).toBeNull();
    expect(mayLeave()).toBe(true);
  }
);

it('does not come back after it was closed, until something new happens', async () => {
  const { now, show } = await setup();
  const { type } = await show();
  vi.useFakeTimers();
  now.answer = 'document_update_failed';
  type('One ');
  await wait(5000);
  fireEvent.click(screen.getByRole('button', { name: 'Close toast' }));
  await wait(120_000);
  expect(notices()).toBe(0);
  screen.getByText('not saved');
  now.answer = 'ok';
  await wait(61_000);
});

it('does not repeat what cannot work, and tries when asked', async () => {
  const { now, show, saved, executeMutation } = await setup();
  const { type, shown } = await show();
  vi.useFakeTimers();
  now.answer = 'document_update_forbidden';
  type('New. ');
  await wait(120_000);
  expect(executeMutation).toHaveBeenCalledTimes(1);
  expect(shown()).toBe('New. Before');
  screen.getByText(/You cannot edit this page/);
  screen.getByRole('button', { name: 'Copy text' });

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(1000);
  expect(executeMutation).toHaveBeenCalledTimes(2);
  screen.getByText(/You cannot edit this page/);

  now.answer = 'ok';
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(1000);
  expect(saved()).toBe('New. Before');
});

it('saves the screen as one new edit when an edit was not valid', async () => {
  const { now, show, saved } = await setup();
  const { type } = await show();
  vi.useFakeTimers();
  now.answer = 'document_invalid';
  type('New. ');
  await wait(2000);
  now.answer = 'ok';
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(1000);
  expect(saved()).toBe('New. Before');
  expect(screen.queryByText('not saved')).toBeNull();
});

it('keeps what others wrote when the screen is saved as one new edit', async () => {
  const { now, show, saved, savedByOther } = await setup();
  const { type, addByOther, text } = await show();
  vi.useFakeTimers();
  now.answer = 'document_invalid';
  type('New. ');
  await wait(2000);
  type('More. ');
  addByOther('By other');
  now.answer = 'ok';
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(1000);
  expect(saved()).toBe('More. New. Before');
  expect(savedByOther()).toBe('By other');
  expect(text()).toContain('By other');
});

it('says so when the screen cannot be made into an edit', async () => {
  const { show, saved } = await setup();
  const { type, shown } = await show();
  vi.useFakeTimers();
  const broken = vi.spyOn(YDoc.prototype, 'update').mockImplementation(() => {
    throw new Error('Invalid object');
  });
  type('New. ');
  await wait(1000);
  expect(notices()).toBe(1);
  expect(shown()).toBe('New. Before');
  expect(mayLeave()).toBe(false);
  broken.mockRestore();
  type('More. ');
  await wait(1000);
  expect(saved()).toBe('More. New. Before');
  expect(screen.queryByText('not saved')).toBeNull();
  expect(mayLeave()).toBe(true);
});

it('goes on after the page was closed, and shows the text when it is opened', async () => {
  const { now, show, saved } = await setup();
  const first = await show();
  now.answer = 'document_update_failed';
  first.type('New. ');
  first.close();
  const second = await show();
  expect(second.shown()).toBe('New. Before');
  second.close();
  now.answer = 'ok';
  await waitFor(() => expect(saved()).toBe('New. Before'), { timeout: 3000 });
});

it('does not miss the last words on a page that was closed and deleted', async () => {
  const { now, show } = await setup();
  const { type, close } = await show();
  now.answer = 'node_not_found';
  type('New. ');
  close();
  vi.useFakeTimers();
  await wait(5000);
  expect(notices()).toBe(0);
  expect(mayLeave()).toBe(true);
});

it('leaves the caret where it was when trying again', async () => {
  const { now, show } = await setup();
  const { type, editor } = await show();
  vi.useFakeTimers();
  act(() => editor.view.focus());
  now.answer = 'document_update_failed';
  type('New. ');
  act(() => {
    editor.commands.setTextSelection(4);
  });
  await wait(5000);
  now.answer = 'ok';
  const again = screen.getByRole('button', { name: 'Try again' });
  // As a browser does it: pressing the button moves the focus, unless the page
  // keeps it from doing so.
  if (fireEvent.mouseDown(again)) act(() => again.focus());
  fireEvent.click(again);
  expect(document.activeElement).toBe(editor.view.dom);
  await wait(1000);
  expect(screen.queryByText('not saved')).toBeNull();
  expect(document.activeElement).toBe(editor.view.dom);
  expect(editor.state.selection.from).toBe(4);
});
