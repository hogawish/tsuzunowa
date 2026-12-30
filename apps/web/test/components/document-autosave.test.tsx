import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { AppType, LocalNode } from '@colanode/client/types';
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
});

const types: AppType[] = ['web', 'desktop', 'mobile'];

let opened: Editor | undefined;

async function openEditor(type: AppType = 'web') {
  const executeMutation = vi.fn().mockResolvedValue({ success: true });
  window.colanode = { executeMutation } as never;
  const node = {
    id: 'page',
    rootId: 'space',
    type: 'page',
    name: 'Test page',
  } as LocalNode;
  const workspace = {
    userId: 'actor',
    accountId: 'account',
    workspaceId: 'workspace',
    collections: {},
  } as never;
  const view = (canEdit: boolean, remote?: string) => (
    <AppContext.Provider value={{ type }}>
      <WorkspaceContext.Provider value={workspace}>
        <DocumentEditor
          node={node}
          state={null}
          updates={
            remote ? [{ id: 'remote', documentId: 'page', data: remote }] : []
          }
          canEdit={canEdit}
        />
      </WorkspaceContext.Provider>
    </AppContext.Provider>
  );
  const rendered = render(view(true));
  const editor = await waitFor(() => {
    const element = rendered.container.querySelector<
      HTMLElement & { editor: Editor }
    >('.tiptap');
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  opened = editor;
  vi.useFakeTimers();
  return { rendered, view, editor, executeMutation };
}

afterEach(() => {
  cleanup();
  // The editor is closed a moment after its page. Left open, it would still
  // look at the page once this file is done and there is none.
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(opened?.isDestroyed).toBe(true);
});

it.each(types)(
  'stores a partial edit while typing continues (%s)',
  async (type) => {
    const { editor, executeMutation, rendered } = await openEditor(type);
    for (let i = 0; i < 6; i++) {
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText('x'));
      });
      await act(() => vi.advanceTimersByTimeAsync(200));
    }
    expect(executeMutation).toHaveBeenCalledTimes(1);
    expect(executeMutation).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'document.update', documentId: 'page' })
    );
    rendered.unmount();
  }
);

it.each(types)(
  'neither saves nor changes a text that is being composed (%s)',
  async (type) => {
    const { editor, executeMutation, rendered, view } = await openEditor(type);
    let composing = true;
    vi.spyOn(editor.view, 'composing', 'get').mockImplementation(
      () => composing
    );
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('にほn'));
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(executeMutation).not.toHaveBeenCalled();

    const other = new YDoc();
    other.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: {
        theirs: {
          id: 'theirs',
          parentId: 'page',
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text: 'Theirs' }],
        },
      },
    });
    rendered.rerender(view(true, encodeState(other.getState())));
    expect(editor.getText()).toContain('にほn');

    composing = false;
    act(() => {
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionend'));
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(executeMutation).toHaveBeenCalledTimes(1);
    const saved = new YDoc();
    saved.applyUpdate(executeMutation.mock.calls[0]![0].update);
    expect(JSON.stringify(saved.getObject<RichTextContent>())).toContain(
      'にほn'
    );
    rendered.unmount();
  }
);

it.each([false, true])(
  'shows the text of others once composing ends (%s)',
  async (typed) => {
    const { editor, executeMutation, rendered, view } =
      await openEditor('desktop');
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('x'));
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    // Begun, and nothing typed yet that is still to be saved.
    const composing = vi
      .spyOn(editor.view, 'composing', 'get')
      .mockReturnValue(true);
    const setContent = vi.spyOn(editor.view, 'dispatch');
    const other = new YDoc();
    other.applyUpdate(executeMutation.mock.calls[0]![0].update);
    other.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: {
        ...other.getObject<RichTextContent>().blocks,
        theirs: {
          id: 'theirs',
          parentId: 'page',
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text: 'Theirs' }],
        },
      },
    });
    rendered.rerender(view(true, encodeState(other.getState())));
    expect(setContent).not.toHaveBeenCalled();
    expect(editor.getText()).not.toContain('Theirs');

    // Given up, it leaves nothing to save, and theirs is shown now.
    composing.mockReturnValue(false);
    act(() => {
      if (typed) {
        editor.view.dispatch(editor.state.tr.insertText('に'));
        editor.view.dispatch(editor.state.tr.delete(2, 3));
      }
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionend'));
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(editor.getText()).toContain('Theirs');
    rendered.unmount();
  }
);

it.each(types)(
  'stores finished words while the next one is already composed (%s)',
  async (type) => {
    const { editor, executeMutation, rendered } = await openEditor(type);
    let composing = false;
    vi.spyOn(editor.view, 'composing', 'get').mockImplementation(
      () => composing
    );
    const read = () => {
      const saved = new YDoc();
      for (const [{ update }] of executeMutation.mock.calls)
        saved.applyUpdate(update);
      return JSON.stringify(saved.getObject<RichTextContent>());
    };
    const compose = async (word: string) => {
      composing = true;
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText(word));
      });
      await act(() => vi.advanceTimersByTimeAsync(900));
      composing = false;
      act(() => {
        editor.view.dom.dispatchEvent(new CompositionEvent('compositionend'));
      });
      await act(() => vi.advanceTimersByTimeAsync(50));
    };
    for (const word of ['一', '二', '三', '四']) await compose(word);
    expect(read()).toContain('一二三');
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(read()).toContain('一二三四');

    // Stored in the middle of a word, the end of it is still to be stored.
    await compose('五');
    composing = true;
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('六'));
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(read()).toContain('一二三四五');
    expect(read()).not.toContain('六');
    composing = false;
    act(() => {
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionend'));
    });
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(read()).toContain('一二三四五六');
    rendered.unmount();
  }
);

it.each(types)(
  'has nothing unsaved when the window closes (%s)',
  async (type) => {
    const { editor, executeMutation, rendered } = await openEditor(type);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('last words'));
    });
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    // A browser asks the person. The apps have no such question, and would
    // just stay open.
    expect(event.defaultPrevented).toBe(type === 'web');
    expect(executeMutation).toHaveBeenCalledTimes(type === 'web' ? 0 : 1);
    rendered.unmount();
  }
);

it.each([true, false])(
  'saves the final pending edit on close only while editing is allowed (%s)',
  async (canEdit) => {
    const { editor, executeMutation, rendered, view } = await openEditor();
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('local text'));
    });
    expect(executeMutation).not.toHaveBeenCalled();
    if (!canEdit) rendered.rerender(view(false));
    rendered.unmount();
    expect(executeMutation).toHaveBeenCalledTimes(canEdit ? 1 : 0);
    if (canEdit) {
      expect(executeMutation).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'document.update',
          userId: 'actor',
          documentId: 'page',
        })
      );
    }
  }
);
