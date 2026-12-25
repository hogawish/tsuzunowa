import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('sonner', () => ({ toast }));
vi.mock(import('@tanstack/react-router'), async (importOriginal) => ({
  ...(await importOriginal()),
  Link: (({ children }: { children: ReactNode }) => <a>{children}</a>) as never,
  useBlocker: (() => {}) as never,
}));
vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/hooks/use-toggle-open', () => ({
  useToggleOpen: () => [true, vi.fn()],
}));

import { findNodePosById } from '@colanode/client/lib';
import type { RichTextContent } from '@colanode/core';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { SharedChildPagesContext } from '@colanode/ui/editor/renderers/shared-page-link';

const block = (
  id: string,
  type: string,
  index: string,
  { parentId = 'here', indent = 0, text = '' } = {}
) => ({
  id,
  type,
  parentId,
  index,
  ...(indent && { attrs: { indent } }),
  ...(text && { content: [{ type: 'text' as const, text }] }),
});
const paragraph = (id: string, index: string, place = {}) =>
  block(id, 'paragraph', index, { text: id, ...place });

const content: RichTextContent = {
  type: 'rich_text',
  blocks: Object.fromEntries(
    [
      paragraph('top', 'a0'),
      paragraph('parent', 'a1'),
      block('page', 'page', 'a2', { indent: 1 }),
      paragraph('between', 'a3'),
      paragraph('plain', 'a4'),
      paragraph('kid', 'a5', { indent: 1 }),
      block('fold', 'toggle', 'a6'),
      paragraph('line', 'a0', { parentId: 'fold' }),
      block('inner', 'page', 'a1', { parentId: 'fold' }),
      paragraph('tail', 'a7'),
    ].map((entry) => [entry.id, entry])
  ),
};
const everything = 'top parent page between plain kid [line inner] tail';

const outline = (parent: ProseMirrorNode): string =>
  parent.children
    .map((child) =>
      child.isTextblock
        ? child.textContent || '_'
        : child.isLeaf
          ? child.attrs.id
          : `[${outline(child)}]`
    )
    .join(' ');

let original: typeof HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = () =>
    new DOMRect(100, 40, 400, 20);
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  toast.error.mockReset();
});
afterEach(() => {
  cleanup();
  HTMLElement.prototype.getBoundingClientRect = original;
});

const open = async () => {
  const save = vi.fn().mockResolvedValue(undefined);
  const rendered = render(
    <WorkspaceContext.Provider
      value={{ userId: 'actor', workspaceId: 'workspace' } as never}
    >
      <SharedChildPagesContext.Provider
        value={
          new Map(
            ['page', 'inner'].map((id) => [id, { id, name: `My ${id}` }])
          ) as never
        }
      >
        <SharedPageEditor
          pageId="here"
          content={content}
          onSave={save}
          onUnsupported={() => {}}
        />
      </SharedChildPagesContext.Provider>
    </WorkspaceContext.Provider>
  );
  const editor = await waitFor(() => {
    const element = rendered.container.querySelector<
      HTMLElement & { editor: Editor }
    >('.tiptap');
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  const { view } = editor;
  const at = (id: string) => findNodePosById(editor.state.doc, id)!;
  const read = () => outline(editor.state.doc);
  expect(read()).toBe(everything);
  const select = (id: string) =>
    act(() => {
      view.focus();
      view.dispatch(
        editor.state.tr.setSelection(
          NodeSelection.create(editor.state.doc, at(id))
        )
      );
    });
  /** From inside the text of one block to inside the text of another. */
  const range = (from: string, to: string) =>
    act(() => {
      view.focus();
      view.dispatch(
        editor.state.tr.setSelection(
          TextSelection.create(editor.state.doc, at(from) + 2, at(to) + 3)
        )
      );
    });
  const clipboard = (type: 'cut' | 'copy' | 'paste', html = '') => {
    const written: Record<string, string> = {};
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, {
      clipboardData: {
        files: [],
        clearData: () => {},
        setData: (kind: string, value: string) => (written[kind] = value),
        getData: (kind: string) => (kind === 'text/html' ? html : ''),
      },
    });
    act(() => {
      view.dom.dispatchEvent(event);
    });
    return { written, event };
  };
  const press = (key: string) =>
    act(async () => {
      fireEvent.keyDown(view.dom, {
        key,
        keyCode: { Backspace: 8, Delete: 46 }[key] ?? 0,
      });
    });
  const type = (text: string) =>
    act(() => {
      fireEvent.keyPress(view.dom, { key: text, charCode: text.charCodeAt(0) });
    });
  const handleOf = (id: string) => {
    const pos = at(id);
    vi.spyOn(view, 'posAtCoords').mockReturnValue({
      pos: editor.state.doc.nodeAt(pos)!.isLeaf ? pos : pos + 1,
      inside: pos,
    });
    fireEvent.mouseMove(view.nodeDOM(pos) as HTMLElement, {
      clientX: 120,
      clientY: 50,
    });
    return screen.findByRole('button', { name: 'Block actions' });
  };
  /** Whether the block can be dragged by its handle. */
  const drag = async (id: string) => {
    const handle = await handleOf(id);
    const event = createEvent.dragStart(handle);
    Object.assign(event, {
      dataTransfer: { clearData() {}, setData() {}, setDragImage() {} },
    });
    fireEvent(handle, event);
    const started = !event.defaultPrevented;
    act(() => {
      fireEvent.dragEnd(window);
    });
    return started;
  };
  const refused = () => {
    expect(read()).toBe(everything);
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining('on a shared page'),
      expect.anything()
    );
  };
  return {
    editor,
    save,
    read,
    select,
    range,
    clipboard,
    press,
    type,
    drag,
    handleOf,
    refused,
  };
};

describe('embedded items on a shared page', () => {
  it.each(['parent', 'fold', 'page'])(
    'refuses to cut %s and leaves the clipboard as it was',
    async (id) => {
      const { select, clipboard, refused } = await open();
      select(id);
      const { written, event } = clipboard('cut');
      refused();
      expect(written).toEqual({});
      // The browser would cut by itself otherwise.
      expect(event.defaultPrevented).toBe(true);
    }
  );

  it('refuses to cut a range of text around one', async () => {
    const { range, clipboard, refused } = await open();
    range('top', 'between');
    expect(clipboard('cut').written).toEqual({});
    refused();
  });

  it.each(['Backspace', 'Delete'])(
    'refuses %s over a range of text around one',
    async (key) => {
      const { range, press, refused } = await open();
      range('top', 'between');
      await press(key);
      refused();
    }
  );

  it('refuses to delete one while its menu is open', async () => {
    const { handleOf, refused } = await open();
    fireEvent.click(await handleOf('page'));
    const menu = await screen.findByRole('menu', { name: 'Block actions' });
    fireEvent.keyDown(menu, { key: 'Delete' });
    refused();
  });

  it('refuses to type or paste over a range around one', async () => {
    const { range, type, clipboard, refused } = await open();
    range('top', 'between');
    type('x');
    refused();
    toast.error.mockClear();
    clipboard('paste', '<p>new</p>');
    refused();
  });

  it('refuses Backspace right after one', async () => {
    const { editor, press, read } = await open();
    act(() => {
      editor.commands.focus();
      editor.commands.setTextSelection(
        findNodePosById(editor.state.doc, 'between')! + 1
      );
    });
    await press('Backspace');
    await press('Backspace');
    expect(read()).toBe(everything);
  });

  it.each(['Backspace', 'Delete'])(
    'refuses %s on a selected block',
    async (key) => {
      const { select, press, refused } = await open();
      select('parent');
      await press(key);
      refused();
    }
  );

  it('does not drag one away from its place', async () => {
    const { drag, refused } = await open();
    expect(await drag('parent')).toBe(false);
    refused();
  });

  it('refuses to drag a range of text around one', async () => {
    const { editor, range, refused } = await open();
    range('top', 'between');
    expect(fireEvent.dragStart(editor.view.dom)).toBe(false);
    refused();
  });

  it('drags a block without one, and a toggle that brings its own', async () => {
    const { drag } = await open();
    expect(await drag('plain')).toBe(true);
    expect(await drag('fold')).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('copies a block with one', async () => {
    const { select, clipboard, read } = await open();
    select('parent');
    expect(clipboard('copy').written['text/html']).toContain('parent');
    expect(read()).toBe(everything);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('cuts, pastes and types where there is none, and saves', async () => {
    const { select, range, clipboard, type, read, save } = await open();
    select('plain');
    expect(clipboard('cut').written['text/html']).toContain('kid');
    expect(read()).toBe('top parent page between [line inner] tail');
    range('top', 'parent');
    type('x');
    expect(read()).toBe('txrent page between [line inner] tail');
    // Pasted under the block, which keeps the item nested in it.
    select('fold');
    clipboard('paste', '<p>new</p>');
    expect(read()).toBe('txrent page between [line inner] new tail');
    expect(toast.error).not.toHaveBeenCalled();
    await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 2000 });
    expect(await screen.findByText('Changes saved')).toBeVisible();
  });
});
