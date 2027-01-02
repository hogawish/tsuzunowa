import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Editor } from '@tiptap/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalFileNode, LocalPageNode } from '@colanode/client/types';
import type { NodeRole } from '@colanode/core';
import { FileSettings } from '@colanode/ui/components/files/file-settings';
import { PageContainer } from '@colanode/ui/components/pages/page-container';
import { PageSettings } from '@colanode/ui/components/pages/page-settings';
import { PageUpdateDialog } from '@colanode/ui/components/pages/page-update-dialog';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { NodeContext } from '@colanode/ui/contexts/node';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const state = vi.hoisted(() => ({
  toast: { info: vi.fn(), error: vi.fn(), warning: vi.fn() },
  mutate: vi.fn(),
  editor: null as unknown,
}));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useRouter: () => ({ navigate: vi.fn(), state: { matches: [] } }),
  useBlocker: () => {},
}));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => ({ data: undefined }),
}));
vi.mock('@colanode/ui/hooks/use-live-query', () => ({
  useLiveQuery: ({ type }: { type: string }) => ({
    data: type.endsWith('.list') ? [] : null,
    isPending: false,
  }),
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/editor/menus', () => ({
  ActionMenu: () => null,
  ToolbarMenu: ({ editor }: { editor: Editor }) => {
    state.editor = editor;
    return <p>Text tools</p>;
  },
}));
vi.mock('@colanode/ui/components/pages/page-export', () => ({
  PageExport: ({ children }: { children: React.ReactNode }) => children,
  PageExportMenuItem: () => null,
}));
vi.mock(
  '@colanode/ui/components/collaborators/node-collaborator-audit',
  () => ({ NodeCollaboratorAudit: () => null })
);

const page = {
  id: 'page',
  rootId: 'space',
  parentId: 'space',
  type: 'page',
  name: 'Rules',
  createdBy: 'someone',
  createdAt: '2026-01-02T03:04:05.000Z',
} as LocalPageNode;
const locked = { ...page, locked: true };

const update = vi.fn();
/** What the changes made to the page so far come to. */
const changed = () =>
  update.mock.calls.reduce(
    (node, [, change]) => {
      change(node);
      return node;
    },
    { ...page }
  );
const App = ({ children }: { children: React.ReactNode }) => (
  <AppContext.Provider value={{ type: 'web' }}>
    <WorkspaceContext.Provider
      value={
        {
          userId: 'actor',
          accountId: 'account',
          workspaceId: 'workspace',
          collections: { nodes: { has: () => true, update } },
        } as never
      }
    >
      {children}
    </WorkspaceContext.Provider>
  </AppContext.Provider>
);
const show = (node: LocalPageNode, role: NodeRole = 'editor') => {
  const view = (node: LocalPageNode, role: NodeRole) => (
    <App>
      <PageContainer page={node} role={role} />
    </App>
  );
  const rendered = render(view(node, role));
  return {
    ...rendered,
    set: (node: LocalPageNode, next = role) =>
      rendered.rerender(view(node, next)),
  };
};
const openEditor = (container: HTMLElement) =>
  waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor: Editor }>(
      '.tiptap'
    );
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
const saves = () =>
  state.mutate.mock.calls.filter(([input]) => input.type === 'document.update');
const title = () => screen.getByRole('textbox', { name: 'Page title' });

beforeEach(() => {
  vi.clearAllMocks();
  state.mutate.mockResolvedValue({ success: true });
  window.colanode = { executeMutation: state.mutate } as never;
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

it('says that a page is locked and lets an editor unlock it', async () => {
  const { container, set } = show(locked);
  const editor = await openEditor(container);
  expect(editor.isEditable).toBe(false);
  expect(screen.queryByText('Text tools')).toBeNull();
  expect(title()).toHaveAttribute('readonly');
  fireEvent.click(screen.getByRole('button', { name: 'Locked' }));
  fireEvent.click(screen.getByRole('button', { name: 'Unlock page' }));
  expect(changed()).toMatchObject({ locked: false });

  set(page);
  expect(screen.queryByText('Locked')).toBeNull();
  expect(editor.isEditable).toBe(true);
  expect(title()).not.toHaveAttribute('readonly');
  expect(state.toast.info).not.toHaveBeenCalled();
});

it('only tells someone who cannot edit, and not in a published version', () => {
  const { set } = show(locked, 'viewer');
  expect(screen.getByText('Locked')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Locked' })).toBeNull();
  set({ ...locked, publicationId: 'publication' } as LocalPageNode);
  expect(screen.queryByText('Locked')).toBeNull();
});

it('saves what was typed when the page is locked in the middle', async () => {
  const { container, set } = show(page);
  const editor = await openEditor(container);
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('half a sentence'));
  });
  title().focus();
  fireEvent.change(title(), { target: { value: 'New rules' } });
  expect(saves()).toHaveLength(0);
  set(locked);
  expect(saves()).toHaveLength(1);
  expect(changed()).toMatchObject({ name: 'New rules' });
  expect(editor.getText()).toContain('half a sentence');
  expect(editor.isEditable).toBe(false);
  expect(state.toast.info).toHaveBeenCalledOnce();
  expect(state.toast.warning).not.toHaveBeenCalled();
});

it('says nothing to someone who was only reading', async () => {
  const { container, set } = show(page);
  await openEditor(container);
  set(locked);
  expect(saves()).toHaveLength(0);
  expect(update).not.toHaveBeenCalled();
  expect(state.toast.info).not.toHaveBeenCalled();
});

it('lets a composition end before it stops the typing', async () => {
  const { container, set } = show(page);
  const editor = await openEditor(container);
  const composing = vi
    .spyOn(editor.view, 'composing', 'get')
    .mockReturnValue(true);
  fireEvent.compositionStart(title());
  title().focus();
  fireEvent.change(title(), { target: { value: 'き' } });
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('か'));
  });
  set(locked);
  expect(editor.isEditable).toBe(true);
  expect(title()).not.toHaveAttribute('readonly');

  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('漢字'));
  });
  composing.mockReturnValue(false);
  fireEvent.compositionEnd(editor.view.dom);
  fireEvent.change(title(), { target: { value: '規則' } });
  fireEvent.compositionEnd(title());
  await waitFor(() => expect(editor.isEditable).toBe(false));
  expect(editor.getText()).toContain('漢字');
  expect(saves().length).toBeGreaterThan(0);
  expect(title()).toHaveAttribute('readonly');
  expect(changed()).toMatchObject({ name: '規則' });
});

it('does not save what someone typed who may no longer edit', async () => {
  const { container, set } = show(page);
  const editor = await openEditor(container);
  act(() => {
    editor.view.dispatch(editor.state.tr.insertText('text'));
  });
  set(locked, 'viewer');
  expect(saves()).toHaveLength(0);
  expect(editor.isEditable).toBe(false);
});

const openMenu = async (node: LocalPageNode, role: NodeRole = 'editor') => {
  render(
    <App>
      <PageSettings page={node} role={role} />
    </App>
  );
  await userEvent.click(document.querySelector('[aria-haspopup="menu"]')!);
};
const item = (name: string | RegExp) =>
  screen.queryByRole('menuitem', { name });

it('is locked from the menu of the page', async () => {
  await openMenu(page);
  await userEvent.click(item('Lock page')!);
  expect(changed()).toMatchObject({ locked: true });
});

it('stops the person who locked it as well', async () => {
  const own = { ...page, createdBy: 'actor' } as LocalPageNode;
  const view = (node: LocalPageNode) => (
    <App>
      <PageSettings page={node} role="admin" />
      <PageContainer page={node} role="admin" />
    </App>
  );
  const { container, rerender } = render(view(own));
  const editor = await openEditor(container);
  const menu = container.querySelector('[aria-haspopup="menu"]')!;
  await userEvent.click(menu);
  await userEvent.click(item('Lock page')!);
  rerender(view({ ...own, ...changed(), createdBy: 'actor' }));

  expect(editor.isEditable).toBe(false);
  expect(title()).toHaveAttribute('readonly');
  await userEvent.click(menu);
  for (const name of ['Rename', 'Update icon'])
    expect(item(name), name).toHaveAttribute('aria-disabled', 'true');
});

it('changes and deletes nothing of a locked page from its menu', async () => {
  await openMenu(locked);
  for (const name of ['Rename', 'Update icon', 'Delete (unlock first)'])
    expect(item(name), name).toHaveAttribute('aria-disabled', 'true');
  await userEvent.click(item('Unlock page')!);
  expect(changed()).toMatchObject({ locked: false });
});

it('is not offered to someone who cannot edit', async () => {
  await openMenu(locked, 'viewer');
  expect(item(/lock page/i)).toBeNull();
});

it('stops a rename that is open when the page is locked', () => {
  const dialog = (node: LocalPageNode) => (
    <App>
      <PageUpdateDialog page={node} role="editor" open onOpenChange={vi.fn()} />
    </App>
  );
  const { rerender } = render(dialog(page));
  expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled();
  rerender(dialog(locked));
  expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled();
  expect(screen.getByText(/This page is locked/)).toBeVisible();
});

it.each([
  [page, 'Delete', false],
  [locked, 'Delete (unlock the page first)', true],
  [{ ...locked, type: 'record' }, 'Delete (unlock the page first)', true],
])('keeps the files of a locked page', async (parent, name, disabled) => {
  render(
    <App>
      <NodeContext.Provider value={{ breadcrumb: [parent] } as never}>
        <FileSettings
          file={{ id: 'file', type: 'file', parentId: 'page' } as LocalFileNode}
          role="editor"
        />
      </NodeContext.Provider>
    </App>
  );
  await userEvent.click(document.querySelector('[aria-haspopup="menu"]')!);
  expect(item(name)!.hasAttribute('aria-disabled')).toBe(disabled);
});

it('stops a shared page once a save says that it is locked', async () => {
  let answer!: (locked: boolean) => void;
  const save = vi
    .fn()
    .mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      })
    )
    .mockResolvedValue(true);
  const onLocked = vi.fn();
  render(
    <App>
      <SharedPageEditor
        pageId="page"
        content={{
          type: 'rich_text',
          blocks: {
            text: {
              id: 'text',
              type: 'paragraph',
              parentId: 'page',
              index: 'a0',
              content: [{ type: 'text', text: 'Text' }],
            },
          },
        }}
        onSave={save}
        onLocked={onLocked}
        onUnsupported={() => {}}
      />
    </App>
  );
  await screen.findByText('Text');
  const editor = state.editor as Editor;
  const type = (text: string) =>
    act(() => {
      editor.commands.insertContentAt(5, text);
    });
  type('!');
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  type('?');
  await act(async () => answer(true));
  expect(editor.isEditable).toBe(false);
  // The second change is on its way too before the page is read again.
  await waitFor(() => expect(onLocked).toHaveBeenCalledOnce());
  expect(save).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(save.mock.calls[1])).toContain('Text?!');
});
