import { fireEvent, render, screen } from '@testing-library/react';
import { Editor, Node, type JSONContent } from '@tiptap/core';
import LegacyQuote from '@tiptap/extension-blockquote';
import { Document } from '@tiptap/extension-document';
import { Paragraph } from '@tiptap/extension-paragraph';
import { Text } from '@tiptap/extension-text';
import { UndoRedo } from '@tiptap/extensions';
import { afterEach, expect, it, vi } from 'vitest';

import {
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib/editor';
import { richTextContentSchema } from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { ContainerIcons } from '@colanode/ui/components/documents/container-icons';
import {
  BlockquoteCommand,
  ContainerCommand,
} from '@colanode/ui/editor/commands/blockquote';
import { BlockIndentExtension } from '@colanode/ui/editor/extensions/block-indent';
import { BlockquoteNode } from '@colanode/ui/editor/extensions/blockquote';
import { BulletListNode } from '@colanode/ui/editor/extensions/bullet-list';
import { Heading1Node } from '@colanode/ui/editor/extensions/heading1';
import { IdExtension } from '@colanode/ui/editor/extensions/id';
import { ListItemNode } from '@colanode/ui/editor/extensions/list-item';
import { OrderedListNode } from '@colanode/ui/editor/extensions/ordered-list';
import { TaskItemNode } from '@colanode/ui/editor/extensions/task-item';
import { TaskListNode } from '@colanode/ui/editor/extensions/task-list';
import { ToggleNode } from '@colanode/ui/editor/extensions/toggle';
import { BlockFormatControls } from '@colanode/ui/editor/menus/block-format-controls';
import { BlockquoteRenderer } from '@colanode/ui/editor/renderers/blockquote';
import { setBlockBackground } from '@colanode/ui/lib/block-formatting';
import { deleteBlock } from '@colanode/ui/lib/block-selection';
import {
  editContainer,
  wrapContainerSelection,
} from '@colanode/ui/lib/container-actions';
import { renderNotionExportDocument } from '@colanode/ui/lib/notion-export-document';
import { buildPageExport } from '@colanode/ui/lib/page-export';

const IMAGE = '01jhzbza2kpyfc2qerwxx8vm06av';
const known = vi.hoisted(() => new Map<string, string>());
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ accountId: 'account', userId: 'user' }),
}));
vi.mock('@colanode/ui/hooks/use-live-query', () => ({
  useLiveQuery: ({ avatarId }: { avatarId: string }) => ({
    data: known.has(avatarId) ? { url: known.get(avatarId) } : null,
  }),
}));
vi.mock('@colanode/ui/components/avatars/avatar-picker', () => ({
  AvatarPicker: ({
    onPick,
    onRemove,
    withIcons,
  }: {
    onPick: (id: string, codePoints?: string) => void;
    onRemove?: () => void;
    withIcons?: boolean;
  }) => (
    <div>
      <button onClick={() => onPick('emoji-id', '1f4cc')}>Pick a pin</button>
      <button onClick={() => onPick(IMAGE)}>Upload</button>
      {withIcons !== false && <button>App icon</button>}
      {onRemove && <button onClick={onRemove}>Remove</button>}
    </div>
  ),
}));

const editors: Editor[] = [];
const create = (content: JSONContent | string, legacy = false) => {
  const editor = new Editor({
    extensions: [
      Document,
      Paragraph,
      Text,
      Heading1Node,
      ToggleNode,
      TaskItemNode,
      TaskListNode,
      OrderedListNode,
      BulletListNode,
      ListItemNode,
      Node.create({
        name: 'file',
        group: 'block',
        atom: true,
        addAttributes: () => ({ id: { default: null } }),
        renderHTML: () => ['file'],
      }),
      Node.create({
        name: 'codeBlock',
        group: 'block',
        content: 'text*',
        code: true,
        renderHTML: () => ['pre', 0],
      }),
      IdExtension,
      BlockIndentExtension,
      legacy ? LegacyQuote : BlockquoteNode,
      UndoRedo,
    ],
    content,
    enableContentCheck: true,
  });
  editors.push(editor);
  editor.view.dom.scrollIntoView = vi.fn();
  return editor;
};
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));
const line = (id: string, text: string, type = 'paragraph') => ({
  type,
  attrs: { id },
  content: [{ type: 'text', text }],
});
const doc = {
  type: 'doc',
  content: [
    {
      type: 'blockquote',
      attrs: {
        id: 'box',
        container: true,
        icon: '💡',
        blockBackground: 'yellow',
      },
      content: [line('h', '予定', 'heading1'), line('a', '本文')],
    },
    line('b', '次'),
  ],
};
const store = (editor: Editor) =>
  mapContentsToBlocks('page', editor.getJSON().content!, new Map());

it('persists the group through a remote document reload and an older quote editor', () => {
  const ydoc = new YDoc();
  ydoc.update(richTextContentSchema, {
    type: 'rich_text',
    blocks: store(create(doc)),
  });
  const remote = new YDoc(encodeState(ydoc.getState()));
  const content = buildEditorContent('page', remote.getObject());
  expect(store(create(content)).box?.attrs).toMatchObject({
    container: true,
    icon: '💡',
  });
  const old = create(content, true);
  old.commands.insertContentAt(old.state.doc.content.size - 1, '！');
  const blocks = store(old);
  expect(blocks.box?.attrs).toEqual({ blockBackground: 'yellow' });
  expect(blocks.a?.parentId).toBe('box');
  expect(blocks.h?.parentId).toBe('box');
  expect(old.getText({ blockSeparator: '' })).toBe('予定本文次！');
});

it('wraps via block controls, changes icon and background, unwraps and deletes with undo/redo', () => {
  const editor = create({
    type: 'doc',
    content: [line('a', '本文'), line('b', '次')],
  });
  const menu = render(
    <BlockFormatControls editor={editor} blockId="a" onApplied={vi.fn()} />
  );
  fireEvent.click(screen.getByText('Wrap in container'));
  const id = editor.state.doc.firstChild!.attrs.id;
  expect(store(editor).a?.parentId).toBe(id);
  expect(store(editor).b?.parentId).toBe('page');
  menu.rerender(
    <BlockFormatControls editor={editor} blockId={id} onApplied={vi.fn()} />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Container icon' }));
  fireEvent.click(screen.getByText('Pick a pin'));
  expect(setBlockBackground(editor, id, 'green')).toBe(true);
  expect(store(editor)[id]?.attrs).toMatchObject({
    icon: '📌',
    blockBackground: 'green',
  });
  expect(editContainer(editor, id, 'unwrap')).toBe(true);
  expect(store(editor).a?.parentId).toBe('page');
  const other = create(doc);
  other.view.dispatch(deleteBlock(other.state, 0)!);
  expect(other.getText()).toBe('次');
  expect(other.commands.undo()).toBe(true);
  expect(store(other).a?.parentId).toBe('box');
  expect(other.commands.redo()).toBe(true);
  expect(other.getText()).toBe('次');
});

it('inserts at slash and rejects stale and read-only actions', () => {
  const editor = create({ type: 'doc', content: [line('a', '/container')] });
  const props = { editor, range: { from: 1, to: 11 }, context: null };
  ContainerCommand.handler(props);
  expect(editor.state.doc.firstChild?.attrs.container).toBe(true);
  expect(editor.state.doc.textContent).toBe('');
  const id = editor.state.doc.firstChild!.attrs.id;
  editor.setEditable(false);
  const before = editor.getJSON();
  ContainerCommand.handler(props);
  expect(editContainer(editor, id, 'unwrap')).toBe(false);
  expect(editContainer(editor, id, 'icon', '✅')).toBe(false);
  expect(editor.getJSON()).toEqual(before);
});

it('round trips page and snapshot export, sanitizes icons and leaves plain quotes alone', async () => {
  const editor = create(doc);
  const snapshot = renderNotionExportDocument(
    {
      id: 'page',
      name: 'Test',
      kind: 'page',
      nextOffset: null,
      children: [],
      files: [],
      content: { type: 'rich_text', blocks: store(editor) },
    },
    new Map(),
    () => '/'
  );
  for (const source of [editor.view.dom, snapshot]) {
    const html = await buildPageExport(source, 'Test');
    const quote = new DOMParser()
      .parseFromString(html, 'text/html')
      .querySelector('blockquote')!;
    expect(quote.dataset).toMatchObject({
      type: 'container',
      icon: '💡',
      blockBackground: 'yellow',
    });
    expect(quote.textContent).toBe('予定本文');
    expect(create(quote.outerHTML).state.doc.firstChild?.attrs.container).toBe(
      true
    );
  }
  const other = create(
    '<blockquote data-type="container" data-icon="https://example.org/image" data-block-background="url(x)"><p>OK</p></blockquote><blockquote><p>Quote</p></blockquote>'
  );
  expect(other.getHTML()).not.toMatch(/example|url\(x/);
  expect(other.state.doc.lastChild?.attrs.container).toBeNull();
  expect(editContainer(editor, 'box', 'icon', '🧑‍💻')).toBe(true);
  // The flag of Scotland, which is spelled with invisible letters.
  const flag = String.fromCodePoint(
    ...[0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f]
  );
  expect(editContainer(editor, 'box', 'icon', flag)).toBe(true);
  expect(editContainer(editor, 'box', 'icon', '📌📌')).toBe(false);
});

it('keeps the final selected block’s nested run, then restores child order and indent on unwrap', () => {
  const editor = create({
    type: 'doc',
    content: [
      line('a', 'one'),
      line('b', 'two'),
      { ...line('c', 'nested'), attrs: { id: 'c', indent: 1 } },
      line('d', 'outside'),
    ],
  });
  editor.commands.setTextSelection({ from: 1, to: 8 });
  expect(wrapContainerSelection(editor)).toBe(true);
  const first = editor.state.doc.firstChild!;
  expect(first.children.map((n) => n.attrs.id)).toEqual(['a', 'b', 'c']);
  expect(first.lastChild?.attrs.indent).toBe(1);
  expect(editContainer(editor, first.attrs.id, 'unwrap')).toBe(true);
  expect(editor.state.doc.children.map((n) => n.attrs.id)).toEqual([
    'a',
    'b',
    'c',
    'd',
  ]);
  expect(store(editor).c?.attrs?.indent).toBe(1);
});

it('moves a mixed group as one slice and releases its children with their original IDs', () => {
  const editor = create({
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        attrs: { id: 'mixed', container: true },
        content: [
          {
            type: 'bulletList',
            attrs: { id: 'list' },
            content: [
              {
                type: 'listItem',
                attrs: { id: 'item' },
                content: [line('entry', 'one')],
              },
            ],
          },
          { type: 'file', attrs: { id: 'image' } },
          line('code', 'x = 1', 'codeBlock'),
        ],
      },
      line('last', 'end'),
    ],
  });
  const { doc, tr } = editor.state;
  const size = doc.firstChild!.nodeSize;
  const slice = doc.slice(0, size);
  tr.delete(0, size);
  editor.view.dispatch(
    tr.replace(tr.doc.content.size, tr.doc.content.size, slice)
  );
  expect(editor.state.doc.lastChild?.attrs.id).toBe('mixed');
  expect(store(editor).image?.parentId).toBe('mixed');
  expect(editContainer(editor, 'mixed', 'unwrap')).toBe(true);
  expect(editor.state.doc.children.map((n) => n.attrs.id)).toEqual([
    'last',
    'list',
    'image',
    'code',
  ]);
  expect(store(editor).entry?.parentId).toBe('item');
  expect(editor.state.doc.lastChild?.textContent).toBe('x = 1');
});

it.each(['slash', 'toolbar', 'menu'])(
  'keeps the next peer outside an indented %s group',
  (method) => {
    const lines = [0, 1, 2, 1, 0].map((indent, i) => {
      const id = 'ABCDE'[i]!;
      return {
        ...line(id, i === 1 && method === 'slash' ? '/container' : id),
        attrs: { id, indent },
      };
    });
    const editor = create({ type: 'doc', content: lines });
    const from = 4;
    editor.commands.setTextSelection(
      method === 'slash' ? from + 10 : { from, to: from + 1 }
    );
    if (method === 'menu')
      expect(editContainer(editor, 'B', 'wrap')).toBe(true);
    else
      expect(
        wrapContainerSelection(
          editor,
          method === 'slash' ? { from, to: from + 10 } : undefined
        )
      ).toBe(true);
    const box = editor.state.doc.child(1);
    expect(editor.state.doc.children.map((n) => n.attrs.indent)).toEqual([
      0, 1, 1, 0,
    ]);
    expect(box.children.map((n) => [n.attrs.id, n.attrs.indent])).toEqual([
      ['B', 0],
      ['C', 1],
    ]);
    expect(editor.state.doc.child(2).attrs.id).toBe('D');
    expect(editContainer(editor, box.attrs.id, 'unwrap')).toBe(true);
    expect(editor.state.doc.children.map((n) => n.attrs.indent)).toEqual([
      0, 1, 2, 1, 0,
    ]);
    expect(editor.state.doc.children.map((n) => n.attrs.id)).toEqual([
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);
  }
);

it('rejects a range starting inside one subtree and ending at a shallower sibling', () => {
  const lines = [0, 1, 2, 1, 0].map((indent, i) => {
    const id = 'ABCDE'[i]!;
    return { ...line(id, id), attrs: { id, indent } };
  });
  const editor = create({ type: 'doc', content: lines });
  const before = editor.getJSON();
  editor.commands.setTextSelection({ from: 7, to: 11 });
  expect(wrapContainerSelection(editor)).toBe(false);
  expect(editor.getJSON()).toEqual(before);
});

const groupDoc = () =>
  create({
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        attrs: { id: 'box', container: true, icon: '💡' },
        content: [line('a', 'a'), line('b', 'b')],
      },
      line('c', '"'),
    ],
  });
it('toggles a normal quote within a container without lifting the wrapper', () => {
  const editor = groupDoc();
  editor.commands.setTextSelection(2);
  expect(editor.commands.unsetBlockquote()).toBe(false);
  editor.commands.toggleBlockquote();
  expect(editor.state.doc.firstChild?.attrs.id).toBe('box');
  expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe('blockquote');
  editor.commands.toggleBlockquote();
  expect(store(editor).a?.parentId).toBe('box');
  expect(store(editor).b?.parentId).toBe('box');
  editor.commands.setTextSelection(9);
  editor.commands.toggleBlockquote();
  expect(editor.state.doc.lastChild?.type.name).toBe('blockquote');
  editor.commands.unsetBlockquote();
  expect(store(editor).c?.parentId).toBe('page');
});
it.each([2, 5, 9])(
  'does not split, lift or absorb across a container on Backspace at %i',
  (pos) => {
    const editor = groupDoc();
    editor.commands.setTextSelection(pos);
    editor.commands.keyboardShortcut('Backspace');
    expect(editor.state.doc.firstChild?.attrs.id).toBe('box');
    expect(editor.state.doc.firstChild?.textContent).toBe('ab');
    expect(store(editor).c?.parentId).toBe('page');
  }
);
it('keeps a quote typed after a container separate', () => {
  const editor = groupDoc();
  editor.commands.setTextSelection(10);
  editor.view.someProp('handleTextInput', (f) =>
    f(editor.view, 10, 10, ' ', () => editor.state.tr)
  );
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.lastChild?.type.name).toBe('blockquote');
  expect(editor.state.doc.lastChild?.attrs.container).toBeNull();
  expect(editor.state.doc.firstChild?.textContent).toBe('ab');
});

it('quotes via slash and keyboard without removing the outer container', () => {
  const editor = create({
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        attrs: { id: 'box', container: true },
        content: [line('a', '/quote')],
      },
    ],
  });
  editor.commands.setTextSelection(8);
  BlockquoteCommand.handler({
    editor,
    range: { from: 2, to: 8 },
    context: null,
  });
  expect(editor.state.doc.firstChild?.attrs.container).toBe(true);
  expect(editor.state.doc.firstChild?.firstChild?.type.name).toBe('blockquote');
  editor.commands.keyboardShortcut('Mod-Shift-b');
  expect(store(editor).a?.parentId).toBe('box');
  editor.commands.keyboardShortcut('Enter');
  expect(editor.state.doc.firstChild?.attrs.id).toBe('box');
});

it('preserves ordinary quote input joins and Backspace lifting', () => {
  const editor = create({
    type: 'doc',
    content: [
      { type: 'blockquote', attrs: { id: 'q' }, content: [line('a', 'a')] },
      line('b', '"'),
    ],
  });
  editor.commands.setTextSelection(7);
  editor.view.someProp('handleTextInput', (f) =>
    f(editor.view, 7, 7, ' ', () => editor.state.tr)
  );
  expect(editor.state.doc.childCount).toBe(1);
  expect(editor.state.doc.firstChild?.childCount).toBe(2);
  editor.commands.keyboardShortcut('Backspace');
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.doc.lastChild?.type.name).toBe('paragraph');
});

it('does not pull an outside paragraph into the last line on Delete', () => {
  const editor = groupDoc();
  editor.commands.setTextSelection(6);
  editor.commands.keyboardShortcut('Delete');
  expect(store(editor).c?.parentId).toBe('page');
  expect(editor.state.doc.firstChild?.textContent).toBe('ab');
});

it('only toggles the innermost ordinary quote across a text selection, even in a quoted container', () => {
  const editor = create({
    type: 'doc',
    content: [
      {
        type: 'blockquote',
        attrs: { id: 'outer' },
        content: [
          {
            type: 'blockquote',
            attrs: { id: 'box', container: true },
            content: [
              {
                type: 'blockquote',
                attrs: { id: 'inner' },
                content: [line('a', 'abc'), line('b', 'def')],
              },
            ],
          },
        ],
      },
    ],
  });
  editor.commands.setTextSelection({ from: 5, to: 11 });
  editor.commands.toggleBlockquote();
  expect(store(editor).box?.parentId).toBe('outer');
  expect(store(editor).inner).toBeUndefined();
  expect(store(editor).a?.parentId).toBe('box');
  expect(store(editor).b?.parentId).toBe('box');
  editor.commands.toggleBlockquote();
  const blocks = store(editor);
  expect(blocks.box?.parentId).toBe('outer');
  expect(blocks[blocks.a!.parentId]?.parentId).toBe('box');
  expect(blocks.a?.parentId).toBe(blocks.b?.parentId);
});

const quoteAtSlash = (editor: Editor) => {
  const pos = editor.state.doc.textContent.indexOf('/quote');
  expect(pos).toBeGreaterThanOrEqual(0);
  let from = 0;
  editor.state.doc.descendants((node, offset) => {
    if (node.isText && node.text?.startsWith('/quote')) from = offset;
  });
  editor.commands.setTextSelection(from + 6);
  const before = editor.state;
  BlockquoteCommand.handler({
    editor,
    range: { from, to: from + 6 },
    context: null,
  });
  return before;
};
it.each([false, true])(
  'converts only the target list item to a quote (container %s)',
  (inside) => {
    const list = {
      type: 'bulletList',
      attrs: { id: 'list' },
      content: ['a', 'b', 'c'].map((id) => ({
        type: 'listItem',
        attrs: { id: 'item-' + id },
        content: [line(id, id === 'b' ? '/quoteB' : id)],
      })),
    };
    const editor = create({
      type: 'doc',
      content: inside
        ? [
            {
              type: 'blockquote',
              attrs: { id: 'box', container: true },
              content: [list],
            },
          ]
        : [list],
    });
    quoteAtSlash(editor);
    const parent = inside ? editor.state.doc.firstChild! : editor.state.doc;
    expect(parent.children.map((n) => n.type.name)).toEqual([
      'bulletList',
      'blockquote',
      'bulletList',
    ]);
    expect(parent.child(1).firstChild?.attrs.id).toBe('b');
    expect(parent.textContent).toBe('aBc');
    expect(store(editor).a?.parentId).toBe('item-a');
    expect(store(editor).c?.parentId).toBe('item-c');
    if (inside) expect(parent.attrs.id).toBe('box');
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe('a/quoteBc');
  }
);
it('leaves the slash, selection, summary and body intact where a quote is invalid', () => {
  const editor = create({
    type: 'doc',
    content: [
      {
        type: 'toggle',
        attrs: { id: 'toggle' },
        content: [line('a', '/quoteTitle'), line('b', 'Body')],
      },
    ],
  });
  const before = quoteAtSlash(editor);
  expect(editor.state.doc.eq(before.doc)).toBe(true);
  expect(editor.state.selection.eq(before.selection)).toBe(true);
});

it.each(['bulletList', 'orderedList', 'taskList'])(
  'converts the sole %s item without dropping its paragraph ID',
  (type) => {
    const editor = create({
      type: 'doc',
      content: [
        {
          type,
          attrs: { id: 'list' },
          content: [
            {
              type: type === 'taskList' ? 'taskItem' : 'listItem',
              attrs: { id: 'li' },
              content: [line('a', '/quoteKeep')],
            },
          ],
        },
      ],
    });
    quoteAtSlash(editor);
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    expect(editor.state.doc.firstChild?.firstChild?.attrs.id).toBe('a');
    expect(editor.state.doc.textContent).toBe('Keep');
  }
);
it('quotes the body of a toggle without lifting its summary and rejects stale input', () => {
  const editor = create({
    type: 'doc',
    content: [
      {
        type: 'toggle',
        attrs: { id: 't' },
        content: [line('a', 'Summary'), line('b', '/quoteBody')],
      },
    ],
  });
  quoteAtSlash(editor);
  expect(store(editor).a?.parentId).toBe('t');
  expect(editor.state.doc.firstChild?.lastChild?.type.name).toBe('blockquote');
  const before = editor.state;
  BlockquoteCommand.handler({
    editor,
    range: { from: 2, to: 8 },
    context: null,
  });
  expect(editor.state.doc.eq(before.doc)).toBe(true);
  expect(editor.state.selection.eq(before.selection)).toBe(true);
});
it('preserves plain paragraph content and ID through slash quote and unquote', () => {
  const editor = create({ type: 'doc', content: [line('a', '/quoteKeep')] });
  quoteAtSlash(editor);
  expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
  expect(editor.state.doc.firstChild?.firstChild?.attrs.id).toBe('a');
  editor.commands.insertContent('/quote');
  quoteAtSlash(editor);
  expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
  expect(editor.state.doc.firstChild?.attrs.id).toBe('a');
  expect(editor.state.doc.textContent).toBe('Keep');
});

const pictured = (icon: string = IMAGE) => ({
  type: 'doc',
  content: [
    {
      type: 'blockquote',
      attrs: { id: 'box', container: true, icon },
      content: [line('a', 'Text')],
    },
  ],
});

it('picks, shows and removes an uploaded image', () => {
  const editor = create(doc);
  const controls = (
    <BlockFormatControls editor={editor} blockId="box" onApplied={vi.fn()} />
  );
  const menu = render(controls);
  const open = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Container icon' }));
  open();
  expect(screen.queryByText('App icon')).toBeNull();
  fireEvent.click(screen.getByText('Upload'));
  expect(store(editor).box?.attrs?.icon).toBe(IMAGE);
  const box = editor.view.dom.querySelector('blockquote')!;
  expect(box.dataset.iconImage).toBe(IMAGE);
  expect(box.dataset.icon).toBeUndefined();
  menu.rerender(
    <BlockFormatControls editor={editor} blockId="box" onApplied={vi.fn()} />
  );
  open();
  fireEvent.click(screen.getByText('Remove'));
  expect(store(editor).box?.attrs?.icon ?? null).toBeNull();
  expect(editor.commands.undo()).toBe(true);
  expect(store(editor).box?.attrs?.icon ?? null).not.toBeNull();
});

it('keeps an uploaded image when copied and drops what is no image ID', () => {
  const copied = create(pictured()).getHTML();
  expect(create(copied).state.doc.firstChild?.attrs.icon).toBe(IMAGE);
  for (const icon of [
    'https://example.com/a.png',
    IMAGE.slice(0, -2) + 'pg',
    IMAGE + '"]{}',
  ]) {
    const editor = create(pictured(icon));
    const box = editor.view.dom.querySelector('blockquote')!;
    expect(box.dataset.iconImage ?? box.dataset.icon).toBeUndefined();
    expect(editContainer(editor, 'box', 'icon', icon)).toBe(false);
  }
});

it('styles the image once it is here and keeps its place until then', () => {
  known.clear();
  const editor = create(pictured());
  const { container, rerender } = render(<ContainerIcons editor={editor} />);
  expect(container.querySelector('style')).toBeNull();
  expect(editor.view.dom.querySelector('blockquote')!.dataset.iconImage).toBe(
    IMAGE
  );
  known.set(IMAGE, 'blob:http://localhost/1');
  rerender(<ContainerIcons editor={editor} />);
  expect(container.querySelector('style')!.textContent).toBe(
    `[data-icon-image="${IMAGE}"]{--container-icon:url("blob:http://localhost/1")}`
  );
  known.clear();
});

it('shows the image to a reader and keeps its place without it', () => {
  const show = (icon: string) => {
    const { container, unmount } = render(
      <BlockquoteRenderer node={pictured(icon).content[0]!} keyPrefix={null} />
    );
    const { dataset, style, textContent } =
      container.querySelector('blockquote')!;
    const shown = [
      dataset.iconImage,
      dataset.icon,
      style.getPropertyValue('--container-icon'),
      textContent,
    ];
    unmount();
    return shown;
  };
  known.set(IMAGE, 'blob:http://localhost/1');
  expect(show(IMAGE)).toEqual([
    IMAGE,
    undefined,
    'url("blob:http://localhost/1")',
    'Text',
  ]);
  known.clear();
  expect(show(IMAGE)).toEqual([IMAGE, undefined, '', 'Text']);
  expect(show('💡')).toEqual([undefined, '💡', '', 'Text']);
  expect(show('https://example.com/a.png')).toEqual([
    undefined,
    undefined,
    '',
    'Text',
  ]);
});

it('holds the image in an exported page and survives one that is lost', async () => {
  const editor = create(pictured());
  const read = async (resolveIcon: () => Promise<Blob | null>) =>
    new DOMParser()
      .parseFromString(
        await buildPageExport(editor.view.dom, 'Test', {
          resolveImage: async () => new Blob(),
          resolveIcon,
        }),
        'text/html'
      )
      .querySelector('blockquote')!;
  // A browser types a kept image by its name, which always ends in .jpeg.
  const png = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
    type: 'image/jpeg',
  });
  const box = await read(async () => png);
  expect(box.querySelector('img')!.src).toMatch(/^data:image\/png/);
  for (const lost of [
    async () => null,
    async () => Promise.reject(new Error('Offline')),
  ]) {
    const without = await read(lost);
    expect(without.querySelector('img')).toBeNull();
    expect(without.textContent).toBe('Text');
  }
});
