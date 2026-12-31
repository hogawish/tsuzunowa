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
import { z } from 'zod/v4';

import type { DocumentUpdate, LocalNode } from '@colanode/client/types';
import {
  type Block,
  blockSchema,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@colanode/ui/editor/menus', () => ({
  ActionMenu: () => null,
  ToolbarMenu: () => <div data-testid="toolbar" />,
}));

beforeEach(() => {
  // JSDOM lacks layout geometry used by ProseMirror's selection scrolling.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  sessionStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const block = (
  id: string,
  index: string,
  content: Block['content'],
  more: Partial<Block> = {}
): Block => ({
  id,
  parentId: 'page',
  index,
  type: 'paragraph',
  content,
  ...more,
});
const text = (value: string, marks?: { type: string }[]) => [
  { type: 'text', text: value, ...(marks && { marks }) },
];
const first = block('first', 'a0', text('First'));
const last = block('last', 'a9', text('Last'));

const futureBlock = block('odd', 'a1', [], { type: 'futureBlock' });
const inFutureBlock = block('inside', 'a0', text('Inside'), {
  parentId: 'odd',
});
const futureMark = block('odd', 'a1', text('Marked', [{ type: 'futureMark' }]));
const futureInline = block('odd', 'a1', [
  ...text('Around'),
  { type: 'futureInline' },
]);
const emptyText = block('odd', 'a1', [
  { type: 'text', text: '' },
  ...text('Middle'),
]);

// A newer version may keep the text of a paragraph in another form.
const textAsString = (id: string, index: string, value: string) =>
  ({ ...block(id, index, []), content: value }) as unknown as Block;
const newerSchema = richTextContentSchema.extend({
  blocks: z.record(
    z.string(),
    blockSchema.extend({
      content: z.union([z.string(), blockSchema.shape.content]),
    })
  ),
}) as unknown as typeof richTextContentSchema;

const body = (...blocks: Block[]): RichTextContent => ({
  type: 'rich_text',
  blocks: Object.fromEntries(blocks.map((each) => [each.id, each])),
});

const open = async (blocks: Block[], type: 'web' | 'desktop' = 'web') => {
  // What everyone has: edits of others are made here, and what is saved ends
  // up here.
  const server = new YDoc();
  server.update(newerSchema, body(...blocks));
  const state = {
    id: 'page',
    revision: '1',
    state: encodeState(server.getState()),
  };
  const executeMutation = vi.fn(async ({ update }: { update: string }) => {
    server.applyUpdate(update);
    return { success: true };
  });
  vi.stubGlobal('colanode', { executeMutation });
  const updates: DocumentUpdate[] = [];
  const view = () => (
    <AppContext.Provider value={{ type }}>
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
  const settle = () => act(() => vi.advanceTimersByTimeAsync(3000));
  await settle();
  return {
    editor,
    server,
    executeMutation,
    settle,
    blocks: () => server.getObject<RichTextContent>().blocks,
    type: (value: string) =>
      act(() => {
        editor.view.dispatch(editor.state.tr.insertText(value, 1));
      }),
    /** Everything on the server reaches this device. */
    receive: () => {
      updates.push({
        id: `update-${updates.length}`,
        documentId: 'page',
        data: encodeState(server.getState()),
      });
      rendered.rerender(view());
    },
    changeElsewhere: (...next: Block[]) => {
      server.update(newerSchema, body(...next));
    },
  };
};

const notice = () => screen.queryAllByRole('alert');

it.each([
  ['a block', [futureBlock]],
  ['a block with others in it', [futureBlock, inFutureBlock]],
  ['a mark', [futureMark]],
  ['something in the text', [futureInline]],
])(
  'shows the rest of a body with %s it does not know, and saves nothing',
  async (_, odd) => {
    const page = await open([first, ...odd, last]);
    const before = page.blocks();
    expect(page.editor.getText()).toContain('First');
    expect(page.editor.getText()).toContain('Last');
    if (odd.length > 1) expect(page.editor.getText()).toContain('Inside');
    if (odd[0] === futureMark)
      expect(page.editor.getText()).toContain('Marked');
    expect(page.editor.isEditable).toBe(false);
    expect(notice()).toHaveLength(1);
    expect(screen.queryByTestId('toolbar')).toBeNull();

    page.type('k');
    await act(async () => {
      fireEvent.keyDown(page.editor.view.dom, { key: 'z', ctrlKey: true });
    });
    await page.settle();
    expect(page.executeMutation).not.toHaveBeenCalled();
    expect(page.blocks()).toEqual(before);
  }
);

it.each(['hello', ''])(
  'saves nothing when a paragraph holds its text as a string (%j)',
  async (value) => {
    const odd = textAsString('odd', 'a1', value);
    const page = await open([first, odd, last]);
    const before = page.blocks();
    expect(before.odd!.content).toBe(value);
    expect(page.editor.getText()).toContain('First');
    expect(page.editor.getText()).toContain(value);
    expect(page.editor.isEditable).toBe(false);
    expect(notice()).toHaveLength(1);
    page.type('k');
    await page.settle();
    expect(page.executeMutation).not.toHaveBeenCalled();
    expect(page.blocks()).toEqual(before);
    cleanup();
    vi.useRealTimers();

    const other = await open([first, last]);
    other.changeElsewhere(first, odd, last);
    other.receive();
    await other.settle();
    expect(other.editor.getText()).toContain('First');
    expect(other.editor.isEditable).toBe(false);
    other.type('k');
    await other.settle();
    expect(other.executeMutation).not.toHaveBeenCalled();
    expect(other.blocks()).toEqual(before);
  }
);

it('stops editing when such a block arrives, and goes on once it is gone', async () => {
  const page = await open([first, last]);
  expect(page.editor.isEditable).toBe(true);
  expect(notice()).toHaveLength(0);

  page.changeElsewhere(first, futureBlock, last);
  page.receive();
  await page.settle();
  expect(page.editor.getText()).toContain('First');
  expect(page.editor.isEditable).toBe(false);
  expect(notice()).toHaveLength(1);
  page.type('k');
  await page.settle();
  expect(page.executeMutation).not.toHaveBeenCalled();
  expect(page.blocks()).toHaveProperty('odd');

  page.changeElsewhere(first, last);
  page.receive();
  await page.settle();
  expect(notice()).toHaveLength(0);
  expect(page.editor.isEditable).toBe(true);
  page.type('Now ');
  await page.settle();
  expect(page.blocks().first!.content).toEqual(text('Now First'));
  expect(page.blocks().last).toBeDefined();
});

it('saves what was being typed when such a block arrives', async () => {
  const page = await open([first, last]);
  page.type('Typed ');
  page.changeElsewhere(first, futureBlock, last);
  page.receive();
  await page.settle();
  page.receive();
  await page.settle();
  expect(page.blocks().first!.content).toEqual(text('Typed First'));
  expect(page.blocks()).toHaveProperty('odd');
  expect(page.editor.getText()).toContain('Typed First');
  expect(page.editor.isEditable).toBe(false);
  expect(notice()).toHaveLength(1);
});

it('shows the body when undo brings such a block back', async () => {
  const page = await open([first, last]);
  page.type('Typed ');
  await page.settle();
  // As if another version had written it into the step that is taken back.
  vi.spyOn(YDoc.prototype, 'undo').mockImplementation(function (this: YDoc) {
    return this.update(richTextContentSchema, body(first, futureBlock, last));
  });
  await act(async () => {
    fireEvent.keyDown(page.editor.view.dom, { key: 'z', ctrlKey: true });
  });
  await page.settle();
  expect(page.editor.getText()).toContain('First');
  expect(page.editor.isEditable).toBe(false);
  expect(notice()).toHaveLength(1);
  const saves = page.executeMutation.mock.calls.length;
  page.type('k');
  await page.settle();
  expect(page.executeMutation).toHaveBeenCalledTimes(saves);
  expect(page.blocks()).toHaveProperty('odd');
});

it('opens a body with an empty run of text as any other', async () => {
  const page = await open([first, emptyText, last]);
  expect(page.editor.getText()).toContain('Middle');
  expect(page.editor.isEditable).toBe(true);
  expect(notice()).toHaveLength(0);
  expect(page.executeMutation).not.toHaveBeenCalled();
  page.type('Now ');
  await page.settle();
  expect(page.blocks().first!.content).toEqual(text('Now First'));
  expect(page.blocks().odd!.content).toEqual(text('Middle'));
  expect(page.blocks().last).toBeDefined();
});

it('keeps a block that was never on screen, and deletes one that was', async () => {
  // Someone deleted the container while someone else wrote in it.
  const lost = block('lost', 'a0', text('Lost'), { parentId: 'deleted' });
  const page = await open([first, lost, last]);
  expect(page.editor.getText()).not.toContain('Lost');
  expect(page.editor.isEditable).toBe(true);
  expect(page.executeMutation).not.toHaveBeenCalled();
  act(() => {
    const { state, view } = page.editor;
    view.dispatch(state.tr.delete(0, state.doc.firstChild!.nodeSize));
  });
  await page.settle();
  expect(page.executeMutation).toHaveBeenCalled();
  expect(page.blocks()).not.toHaveProperty('first');
  expect(page.blocks().lost).toEqual(lost);
  expect(page.blocks()).toHaveProperty('last');
});

it('deletes a block that was written here', async () => {
  const page = await open([first, last]);
  act(() => {
    page.editor.commands.insertContentAt(0, {
      type: 'paragraph',
      attrs: { id: 'mine' },
      content: text('Mine'),
    });
  });
  await page.settle();
  expect(page.blocks()).toHaveProperty('mine');
  act(() => {
    const { state, view } = page.editor;
    view.dispatch(state.tr.delete(0, state.doc.firstChild!.nodeSize));
  });
  await page.settle();
  expect(page.blocks()).not.toHaveProperty('mine');
  expect(page.blocks()).toHaveProperty('first');
});

it('says what to do next, also when reloading did not help', async () => {
  await open([first, futureBlock]);
  screen.getByRole('button', { name: 'Reload' });
  expect(notice()[0]).toHaveTextContent(/Reload to get it/);
  cleanup();
  vi.useRealTimers();

  // The same page in the same tab, after a reload.
  vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(1);
  await open([first, futureBlock]);
  expect(notice()[0]).toHaveTextContent(/Reloading did not help/);
  expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  cleanup();
  vi.useRealTimers();

  await open([first, futureBlock], 'desktop');
  expect(notice()[0]).toHaveTextContent(/Update the app/);
});

const inEachOther = (inner: 'quotes' | 'columns', c: string, d: string) => {
  const box = (id: string, index: string, parentId: string) =>
    block(id, index, null, { type: 'blockquote', parentId });
  const inside = (id: string, parentId: string, index = 'a0') =>
    block(id, index, text(id), { parentId });
  return [
    first,
    box('c', 'a1', c),
    box('d', 'a2', d),
    inside('In c', 'c'),
    ...(inner === 'quotes'
      ? [inside('In d', 'd')]
      : [
          block('list', 'a0', null, { type: 'columnList', parentId: 'd' }),
          block('left', 'a0', null, { type: 'column', parentId: 'list' }),
          block('right', 'a1', null, { type: 'column', parentId: 'list' }),
          inside('In d', 'left'),
          inside('In d too', 'right'),
        ]),
    last,
  ];
};

it.each(['quotes', 'columns'] as const)(
  'keeps %s that two people moved into each other',
  async (inner) => {
    const all = inEachOther(inner, 'd', 'c').map(({ id }) => id);
    const texts = inner === 'quotes' ? ['In d'] : ['In d', 'In d too'];
    const check = (page: Awaited<ReturnType<typeof open>>) => {
      for (const value of ['First', 'In c', ...texts, 'Last'])
        expect(page.editor.getText().split(value).length).toBeGreaterThan(1);
      expect(page.editor.isEditable).toBe(true);
      expect(notice()).toHaveLength(0);
    };

    const page = await open(inEachOther(inner, 'page', 'page'));
    page.changeElsewhere(...inEachOther(inner, 'd', 'c'));
    page.receive();
    await page.settle();
    check(page);
    const shown = page.editor.getJSON();
    expect(page.executeMutation).not.toHaveBeenCalled();
    page.type('k');
    await page.settle();
    check(page);
    expect(Object.keys(page.blocks()).sort()).toEqual([...all].sort());
    expect(page.blocks().c!.parentId).toBe('page');
    expect(page.blocks().d!.parentId).toBe('c');
    cleanup();
    vi.useRealTimers();

    const later = await open(inEachOther(inner, 'd', 'c'));
    check(later);
    expect(later.editor.getJSON()).toEqual(shown);
    expect(later.executeMutation).not.toHaveBeenCalled();
    later.type('k');
    await later.settle();
    check(later);
    expect(Object.keys(later.blocks()).sort()).toEqual([...all].sort());
  }
);
