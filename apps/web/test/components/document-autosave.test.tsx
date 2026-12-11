import { act, render, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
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

async function openEditor() {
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
  const view = (canEdit: boolean) => (
    <AppContext.Provider value={{ type: 'web' }}>
      <WorkspaceContext.Provider value={workspace}>
        <DocumentEditor
          node={node}
          state={null}
          updates={[]}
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
  vi.useFakeTimers();
  return { rendered, view, editor, executeMutation };
}

afterEach(() => vi.useRealTimers());

it('stores a partial edit while typing continues', async () => {
  const { editor, executeMutation, rendered } = await openEditor();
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
});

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
