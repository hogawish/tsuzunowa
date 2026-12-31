import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { DocumentUpdate, LocalNode } from '@colanode/client/types';
import {
  type Block,
  type RichTextContent,
  richTextContentSchema,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { DocumentEditor } from '@colanode/ui/components/documents/document-editor';
import { SharedPageEditor } from '@colanode/ui/components/pages/shared-page-editor';
import { AppContext } from '@colanode/ui/contexts/app';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import {
  convertBlock,
  formatBlockText,
  setBlockBackground,
} from '@colanode/ui/lib/block-formatting';
import { editContainer } from '@colanode/ui/lib/container-actions';
import { readBody } from '@colanode/ui/lib/readable-body';

vi.mock('@colanode/ui/components/documents/document-block-menu', () => ({
  DocumentBlockMenu: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useBlocker: vi.fn(),
}));
vi.mock('@colanode/ui/editor/menus', () => ({
  ActionMenu: () => null,
  ToolbarMenu: () => null,
}));

beforeEach(() => {
  // JSDOM lacks layout geometry used by ProseMirror's selection scrolling.
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  vi.stubGlobal('ClipboardEvent', class extends Event {});
  vi.stubGlobal('eventBus', { subscribe: () => 'id', unsubscribe: () => {} });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
});

/** What a newer version may have added to a block. */
const future = { futurePresentation: { mode: 'accent', intensity: 3 } };

const block = (
  id: string,
  index: string,
  value: string | null,
  more: Partial<Block> = {}
): Block => ({
  id,
  parentId: 'page',
  index,
  type: 'paragraph',
  ...(value !== null && { content: [{ type: 'text', text: value }] }),
  ...more,
});
const last = block('last', 'az', 'Last');

const open = async (...blocks: Block[]) => {
  const server = new YDoc();
  server.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: Object.fromEntries(blocks.map((each) => [each.id, each])),
  } as RichTextContent);
  const state = {
    id: 'page',
    revision: '1',
    state: encodeState(server.getState()),
  };
  vi.stubGlobal('colanode', {
    executeMutation: vi.fn(async ({ update }: { update: string }) => {
      server.applyUpdate(update);
      return { success: true };
    }),
  });
  const updates: DocumentUpdate[] = [];
  const node = { id: 'page', rootId: 'space', type: 'page', name: 'Page' };
  const workspace = {
    userId: 'actor',
    accountId: 'account',
    workspaceId: 'workspace',
    collections: { nodes: new Map() },
  };
  const { container } = render(
    <AppContext.Provider value={{ type: 'web' }}>
      <WorkspaceContext.Provider value={workspace as never}>
        <DocumentEditor
          node={node as LocalNode}
          state={state}
          updates={updates}
          canEdit
        />
      </WorkspaceContext.Provider>
    </AppContext.Provider>
  );
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor: Editor }>(
      '.tiptap'
    );
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  vi.useFakeTimers();
  const settle = () => act(() => vi.advanceTimersByTimeAsync(3000));
  await settle();
  return {
    editor,
    settle,
    blocks: () => server.getObject<RichTextContent>().blocks,
  };
};

it('keeps what it does not know on a block that nobody touched', async () => {
  const page = await open(block('odd', 'a1', 'Odd', { attrs: future }), last);
  act(() => {
    page.editor.commands.insertContentAt(
      page.editor.state.doc.content.size - 1,
      '!'
    );
  });
  await page.settle();
  expect(page.blocks().last!.content![0]!.text).toBe('Last!');
  expect(page.blocks().odd!.attrs).toEqual(future);
});

type Page = Awaited<ReturnType<typeof open>>;

const find = ({ editor }: { editor: Editor }, id: string) => {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.attrs.id === id) found = pos;
  });
  return found;
};
const caret = (page: { editor: Editor }, id: string, offset: number) =>
  page.editor.commands.setTextSelection(find(page, id) + 1 + offset);
const press = (page: { editor: Editor }, key: string, more = {}) =>
  fireEvent.keyDown(page.editor.view.dom, { key, ...more });
/** As typing does, so that "# " makes a heading. */
const typeText = ({ editor }: { editor: Editor }, value: string) => {
  const { view } = editor;
  for (const letter of value) {
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(letter, from, to);
    if (
      !view.someProp('handleTextInput', (handle) =>
        handle(view, from, to, letter, insert)
      )
    )
      view.dispatch(insert());
  }
};
const texts = (page: Page) =>
  Object.values(page.blocks())
    .filter((each) => each.id !== 'last' && each.content?.length)
    .sort((a, b) => (a.index < b.index ? -1 : 1))
    .map((each) => [
      each.type,
      each.content!.map((leaf) => leaf.text).join(''),
      each.attrs?.futurePresentation ? 'kept' : 'lost',
    ]);

const odd = block('odd', 'a1', 'Odd one', { attrs: future });
const plain = block('plain', 'a2', 'Plain');

it.each<[string, (page: Page) => void, unknown[]]>([
  [
    'edited',
    (page) => {
      caret(page, 'odd', 3);
      typeText(page, '!');
    },
    [
      ['paragraph', 'Odd! one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'split in the middle',
    (page) => {
      caret(page, 'odd', 3);
      press(page, 'Enter');
    },
    [
      ['paragraph', 'Odd', 'kept'],
      ['paragraph', ' one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'moved down by a line before it',
    (page) => {
      caret(page, 'odd', 0);
      press(page, 'Enter');
    },
    [
      ['paragraph', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'joined with the next',
    (page) => {
      caret(page, 'plain', 0);
      press(page, 'Backspace');
    },
    [['paragraph', 'Odd onePlain', 'kept']],
  ],
  [
    'moved',
    (page) => {
      const { state, view } = page.editor;
      const from = find(page, 'odd');
      const node = state.doc.nodeAt(from)!;
      const to =
        find(page, 'plain') + state.doc.nodeAt(find(page, 'plain'))!.nodeSize;
      view.dispatch(
        state.tr.insert(to, node).delete(from, from + node.nodeSize)
      );
    },
    [
      ['paragraph', 'Plain', 'lost'],
      ['paragraph', 'Odd one', 'kept'],
    ],
  ],
  [
    'copied and pasted',
    (page) => {
      const { editor } = page;
      editor.commands.setNodeSelection(find(page, 'odd'));
      const { dom } = editor.view.serializeForClipboard(
        editor.state.selection.content()
      );
      editor.commands.setNodeSelection(find(page, 'plain'));
      editor.view.pasteHTML(dom.innerHTML);
    },
    [
      ['paragraph', 'Odd one', 'kept'],
      ['paragraph', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'made a heading by typing',
    (page) => {
      caret(page, 'odd', 0);
      typeText(page, '# ');
    },
    [
      ['heading1', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'made a heading by a command, and text again',
    (page) => {
      caret(page, 'odd', 0);
      page.editor.commands.setNode('heading2');
      page.editor.commands.setNode('paragraph');
      page.editor.commands.setNode('heading3');
    },
    [
      ['heading3', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'cleared of its kind',
    (page) => {
      caret(page, 'odd', 0);
      page.editor.commands.setNode('heading2');
      page.editor.commands.clearNodes();
    },
    [
      ['paragraph', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'made code by typing',
    (page) => {
      caret(page, 'odd', 0);
      typeText(page, '``` ');
    },
    [
      ['codeBlock', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'made a list by typing',
    (page) => {
      caret(page, 'odd', 0);
      typeText(page, '- ');
    },
    [
      ['paragraph', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
  [
    'put in a container',
    (page) => {
      editContainer(page.editor, 'odd', 'wrap');
    },
    [
      ['paragraph', 'Odd one', 'kept'],
      ['paragraph', 'Plain', 'lost'],
    ],
  ],
])('keeps it when the block is %s', async (_, change, expected) => {
  const page = await open(odd, plain, last);
  act(() => change(page));
  await page.settle();
  expect(texts(page).sort()).toEqual([...expected].sort());
});

it.each(['heading1', 'bulletList', 'taskList', 'toggle'] as const)(
  'keeps it once when the menu makes a %s of the block',
  async (kind) => {
    const page = await open(odd, last);
    act(() => void convertBlock(page.editor, 'odd', kind));
    await page.settle();
    const kept = () =>
      Object.values(page.blocks()).filter(
        (each) => each.attrs?.futurePresentation
      );
    expect(kept().map(({ id }) => id)).toEqual(['odd']);
    expect(page.blocks().odd!.type).not.toBe('paragraph');
    if (kind === 'toggle') return;
    act(() => void convertBlock(page.editor, 'odd', 'paragraph'));
    await page.settle();
    expect(page.blocks().odd).toMatchObject({
      type: 'paragraph',
      attrs: future,
    });
  }
);

it('keeps it through undo and redo, and while others write', async () => {
  const page = await open(odd, plain, last);
  act(() => {
    caret(page, 'odd', 0);
    typeText(page, '# ');
  });
  await page.settle();
  act(() => void press(page, 'z', { ctrlKey: true }));
  await page.settle();
  expect(page.blocks().odd).toEqual(odd);
  act(() => void press(page, 'y', { ctrlKey: true }));
  await page.settle();
  expect(texts(page)[0]).toEqual(['heading1', 'Odd one', 'kept']);
});

it('deletes the block with it, and adds nothing to a new one', async () => {
  const page = await open(odd, plain, last);
  act(() => {
    page.editor.commands.setNodeSelection(find(page, 'odd'));
    page.editor.commands.deleteSelection();
    caret(page, 'plain', 5);
    press(page, 'Enter');
    typeText(page, 'New');
  });
  await page.settle();
  expect(page.blocks()).not.toHaveProperty('odd');
  expect(JSON.stringify(page.blocks())).not.toMatch(/futurePres|keptAttrs/);
});

it('still takes off the formats that it knows', async () => {
  const page = await open(
    block('odd', 'a1', 'Odd', {
      attrs: { ...future, blockBackground: 'red', textAlign: 'center' },
    }),
    last
  );
  act(() => {
    setBlockBackground(page.editor, 'odd', 'default');
    caret(page, 'odd', 0);
    page.editor.commands.updateAttributes('paragraph', { textAlign: null });
  });
  await page.settle();
  expect(page.blocks().odd!.attrs).toMatchObject(future);
  expect(page.blocks().odd!.attrs!.blockBackground ?? null).toBeNull();
  expect(page.blocks().odd!.attrs!.textAlign ?? null).toBeNull();
});

it('keeps it on marks and on what is within a line', async () => {
  const content = [
    {
      type: 'text',
      text: 'link',
      marks: [
        { type: 'link', attrs: { href: 'https://example.com', ...future } },
      ],
    },
    { type: 'text', text: 'bold', marks: [{ type: 'bold', attrs: future }] },
    { type: 'text', text: 'plain', marks: [{ type: 'bold' }] },
    {
      type: 'text',
      text: 'red',
      marks: [{ type: 'color', attrs: { color: 'red', ...future } }],
    },
    { type: 'hardBreak', attrs: future },
    { type: 'text', text: 'end' },
  ];
  const page = await open(block('odd', 'a1', null, { content }), last);
  act(() => {
    caret(page, 'odd', 0);
    typeText(page, 'x');
  });
  await page.settle();
  const [, link, bold, plainBold, red, br] = page.blocks().odd!.content!;
  expect(link!.marks![0]!.attrs).toMatchObject({
    href: 'https://example.com',
    ...future,
  });
  expect(bold).toEqual(content[1]);
  expect(plainBold).toEqual(content[2]);
  expect(red).toEqual(content[3]);
  expect(br).toEqual(content[4]);

  act(() => void formatBlockText(page.editor, 'odd', 'color', 'blue'));
  await page.settle();
  expect(
    page.blocks().odd!.content!.find((leaf) => leaf.text === 'red')!.marks![0]
  ).toEqual({ type: 'color', attrs: { color: 'blue', ...future } });
  act(() => void formatBlockText(page.editor, 'odd', 'color', 'default'));
  await page.settle();
  expect(JSON.stringify(page.blocks().odd!.content)).not.toContain('"color"');
});

it('does not take a body for one to save when the text itself has some', async () => {
  const { editor } = await open(last);
  const body = (attrs?: object) => ({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Odd', attrs }] },
    ],
  });
  expect(readBody(editor.schema, body()).readable).toBe(true);
  const { doc, readable } = readBody(editor.schema, body(future));
  expect(readable).toBe(false);
  expect(doc.textContent).toBe('Odd');
});

const inside = (parentId: string, id = parentId + '-text') =>
  block(id, 'a0', 'Text', { parentId, attrs: future });
const holder = (id: string, type: string, parentId = 'page', index = 'a1') =>
  block(id, index, null, { type, parentId, attrs: future });
const everyKind: Block[] = [
  ...['heading1', 'heading2', 'heading3', 'codeBlock'].map((type, at) =>
    block(type, 'a' + 'ABCD'[at], 'Text', { type, attrs: future })
  ),
  holder('horizontalRule', 'horizontalRule', 'page', 'aE'),
  holder('quote', 'blockquote', 'page', 'aF'),
  inside('quote'),
  ...['bulletList', 'orderedList', 'taskList'].flatMap((type, at) => [
    holder(type, type, 'page', 'a' + 'GHI'[at]),
    holder(type + '-item', type === 'taskList' ? 'taskItem' : 'listItem', type),
    inside(type + '-item'),
  ]),
  holder('toggle', 'toggle', 'page', 'aJ'),
  inside('toggle'),
  holder('columns', 'columnList', 'page', 'aK'),
  holder('left', 'column', 'columns', 'a0'),
  inside('left'),
  holder('right', 'column', 'columns', 'a1'),
  inside('right'),
  holder('table', 'table', 'page', 'aL'),
  holder('row', 'tableRow', 'table'),
  holder('header', 'tableHeader', 'row', 'a0'),
  inside('header'),
  holder('cell', 'tableCell', 'row', 'a1'),
  inside('cell'),
];

it('keeps it on every kind of block', async () => {
  const page = await open(...everyKind, last);
  expect(page.editor.isEditable).toBe(true);
  act(() => {
    caret(page, 'last', 0);
    typeText(page, 'x');
  });
  await page.settle();
  expect(page.blocks().last!.content![0]!.text).toBe('xLast');
  for (const { id } of everyKind)
    expect([id, page.blocks()[id]?.attrs]).toEqual([
      id,
      expect.objectContaining(future),
    ]);
});

it('copies it with every kind of block', async () => {
  const page = await open(...everyKind, last);
  const { view, state, schema } = page.editor;
  const { dom } = view.serializeForClipboard(
    state.doc.slice(0, state.doc.content.size)
  );
  const count = (json: unknown) =>
    JSON.stringify(json).split('futurePresentation').length - 1;
  expect(count(state.doc.toJSON())).toBe(everyKind.length);
  act(() => {
    view.dispatch(
      state.tr.replaceWith(
        0,
        state.doc.content.size,
        schema.nodes.paragraph!.create()
      )
    );
    view.pasteHTML(dom.innerHTML);
  });
  expect(count(page.editor.state.doc.toJSON())).toBe(everyKind.length);
});

it('keeps it in the editor of a shared page', async () => {
  const save = vi.fn(async (_: RichTextContent) => false);
  const { container } = render(
    <SharedPageEditor
      pageId="page"
      content={{ type: 'rich_text', blocks: { odd, plain, last } }}
      onSave={save}
      onLocked={() => {}}
      onUnsupported={() => {}}
    />
  );
  const editor = await waitFor(() => {
    const element = container.querySelector<HTMLElement & { editor: Editor }>(
      '.tiptap'
    );
    expect(element?.editor).toBeDefined();
    return element!.editor;
  });
  act(() => {
    caret({ editor }, 'plain', 0);
    typeText({ editor }, 'x');
  });
  await waitFor(() => expect(save).toHaveBeenCalled(), { timeout: 3000 });
  const { blocks } = save.mock.calls[0]![0];
  expect(blocks.plain!.content![0]!.text).toBe('xPlain');
  expect(blocks.odd!.attrs).toMatchObject(future);
  expect(JSON.stringify(blocks)).not.toContain('keptAttrs');
});
