import { act, cleanup, render, waitFor } from '@testing-library/react';
import { TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

beforeEach(() => {
  // JSDOM lacks the layout that the editor and the menus ask for.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  vi.stubGlobal('eventBus', eventBus);
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

const block = (id: string, index: string, text: string) => ({
  id,
  type: 'paragraph',
  parentId: 'page',
  index,
  content: text ? [{ type: 'text', text }] : [],
});

const open = async () => {
  const server = new YDoc();
  server.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: {
      above: block('above', 'a0', 'Above'),
      mine: block('mine', 'a1', 'Mine'),
      below: block('below', 'a2', 'Below'),
    },
  });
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
    executeQuery: vi.fn(async () => []),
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
  const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  /** Someone else changes the body, and it arrives here. */
  const other = async (change: (blocks: RichTextContent['blocks']) => void) => {
    const doc = new YDoc(server.getState());
    const now = doc.getObject<RichTextContent>();
    change(now.blocks);
    receive(encodeState(doc.update(richTextContentSchema, now)!));
    await act(async () => rendered.rerender(view()));
    await wait(300);
  };
  const lineAt = (id: string) => {
    let place = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.attrs.id === id) place = pos + 1;
    });
    return place;
  };
  return {
    editor,
    wait,
    other,
    lineAt,
    select: (from: number, to: number) =>
      act(async () => {
        const { state } = editor;
        editor.view.dispatch(
          state.tr.setSelection(
            TextSelection.create(
              state.doc,
              lineAt('mine') + from,
              lineAt('mine') + to
            )
          )
        );
      }),
    /** Types at the end of the own line, and has it saved. */
    type: async (text: string) => {
      await act(async () => {
        const { state } = editor;
        const line = state.doc.resolve(lineAt('mine'));
        const tr = state.tr.insertText(text, line.end());
        editor.view.dispatch(
          tr.setSelection(
            TextSelection.create(tr.doc, line.end() + text.length)
          )
        );
      });
      await wait(1500);
      await act(async () => rendered.rerender(view()));
      await wait(300);
    },
    press: (key: string) =>
      act(async () => {
        document.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true })
        );
      }),
  };
};

type Blocks = RichTextContent['blocks'];
const write = (blocks: Blocks, id: string, text: string) => {
  blocks[id]!.content = [{ type: 'text', text }];
};
const places: [string, (blocks: Blocks, count: number) => void][] = [
  ['below', (blocks, count) => write(blocks, 'below', `Below ${count}`)],
  ['above', (blocks, count) => write(blocks, 'above', `Above ${count}`)],
  [
    'above and below at once',
    (blocks, count) => {
      write(blocks, 'above', `Above ${count}`);
      write(blocks, 'below', `Below ${count}`);
    },
  ],
  [
    'a new line above',
    (blocks, count) => {
      blocks[`new${count}`] = block(`new${count}`, `Zz${count}`, 'New');
    },
  ],
];

/** Counts how often it is taken off the screen or put there. */
const watch = (find: () => Element | null) => {
  const first = find();
  let changes = 0;
  const observer = new MutationObserver((records) => {
    for (const { addedNodes, removedNodes } of records)
      for (const node of [...addedNodes, ...removedNodes])
        if (node.contains(first) || node.contains(find())) changes++;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return { first, changes: () => changes };
};

const chosen = (menu: Element | null) => {
  const items = [...(menu?.querySelectorAll('button') ?? [])];
  return items.findIndex((item) => item.classList.contains('bg-accent'));
};

describe.each(places)('while someone else writes %s', (_, change) => {
  it.each([
    ['/', '#slash-command', 5],
    [' /he', '#slash-command', 2],
    [' @', '#mention-command', 2],
  ])(
    'the menu of "%s" stays open at the chosen item',
    async (typed, selector, steps) => {
      const page = await open();
      const find = () => document.querySelector(selector);
      await page.type(typed.startsWith(' ') ? typed : ` ${typed}`);
      expect(find()).not.toBeNull();
      for (let step = 0; step < steps; step++) await page.press('ArrowDown');
      expect(chosen(find())).toBe(steps);
      const name = find()!.querySelectorAll('button')[steps]!.textContent;

      const seen = watch(find);
      for (let count = 1; count <= 3; count++)
        await page.other((blocks) => change(blocks, count));

      expect(find()).toBe(seen.first);
      expect(seen.changes()).toBe(0);
      expect(chosen(find())).toBe(steps);
      expect(find()!.querySelectorAll('button')[steps]!.textContent).toBe(name);
    }
  );

  it.each([
    ['forwards', 1, 3],
    ['backwards', 3, 1],
  ])('the bar over text selected %s stays', async (_, from, to) => {
    const page = await open();
    const find = () =>
      document.querySelector('[aria-label="Wrap in container"]');
    page.editor.view.focus();
    await page.select(from, to);
    await page.wait(600);
    expect(find()).not.toBeNull();

    const seen = watch(find);
    for (let count = 1; count <= 3; count++)
      await page.other((blocks) => change(blocks, count));

    expect(find()).toBe(seen.first);
    expect(seen.changes()).toBe(0);
    const { anchor, head } = page.editor.state.selection;
    const line = page.lineAt('mine');
    expect([anchor - line, head - line]).toEqual([from, to]);
  });
});

it('chooses with the menu in the line it was opened in', async () => {
  const page = await open();
  await page.type(' /');
  await page.other((blocks) =>
    write(blocks, 'above', 'Much longer than it was')
  );
  const items = [...document.querySelectorAll('#slash-command button')];
  const index = items.findIndex((item) =>
    item.textContent!.startsWith('Heading 1')
  );
  for (let step = 0; step < index; step++) await page.press('ArrowDown');
  await page.press('Enter');
  await page.wait(100);
  expect(page.editor.getJSON().content!.slice(0, 2)).toMatchObject([
    { type: 'paragraph', content: [{ text: 'Much longer than it was' }] },
    { type: 'heading1', content: [{ text: 'Mine ' }] },
  ]);
});

it('looks for what is typed next, from the first item', async () => {
  const page = await open();
  await page.type(' /');
  for (let step = 0; step < 4; step++) await page.press('ArrowDown');
  const all = document.querySelectorAll('#slash-command button').length;
  await page.other((blocks) => write(blocks, 'below', 'Changed'));
  await page.type('he');
  const menu = document.querySelector('#slash-command');
  expect(menu!.querySelectorAll('button').length).toBeLessThan(all);
  expect(chosen(menu)).toBe(0);
});

it('closes the menu when someone else deletes the line', async () => {
  const page = await open();
  await page.type(' /');
  expect(document.querySelector('#slash-command')).not.toBeNull();
  await page.other((blocks) => {
    delete blocks.mine;
  });
  expect(document.querySelector('#slash-command')).toBeNull();
  expect(page.editor.getText()).not.toContain('Mine');
});
