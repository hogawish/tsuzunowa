import { Editor, type JSONContent } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it } from 'vitest';

import {
  BlockquoteNode,
  BoldMark,
  BulletListNode,
  ColumnListNode,
  ColumnNode,
  DividerNode,
  DocumentNode,
  HardBreakNode,
  Heading1Node,
  IdExtension,
  ListItemNode,
  ParagraphNode,
  TableCellNode,
  TableHeaderNode,
  TableNode,
  TableRowNode,
  TextNode,
  ToggleNode,
} from '@colanode/ui/editor/extensions';
import { showDocument } from '@colanode/ui/editor/show-document';

let editor: Editor;
afterEach(() => editor.destroy());

const text = (value: string) => (value ? [{ type: 'text', text: value }] : []);
const line = (id: string, value = id, type = 'paragraph'): JSONContent => ({
  type,
  attrs: { id },
  content: text(value),
});
const block = (type: string, id: string, ...content: JSONContent[]) => ({
  type,
  attrs: { id },
  content,
});

const open = (content: JSONContent[]) => {
  editor = new Editor({
    extensions: [
      IdExtension,
      DocumentNode,
      TextNode,
      ParagraphNode,
      Heading1Node,
      HardBreakNode,
      BlockquoteNode,
      BulletListNode,
      ListItemNode,
      ToggleNode,
      ColumnListNode,
      ColumnNode,
      TableNode,
      TableRowNode,
      TableCellNode,
      TableHeaderNode,
      DividerNode,
      BoldMark,
    ],
    content: { type: 'doc', content },
  });
};
const show = (content: JSONContent[]) => {
  const next = editor.schema.nodeFromJSON({ type: 'doc', content });
  next.check();
  showDocument(editor, next);
  expect(editor.state.doc.toJSON()).toEqual(next.toJSON());
};
const startOf = (id: string) => {
  let start = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.attrs.id === id) start = pos + 1;
  });
  return start;
};
const select = (id: string, offset: number) =>
  editor.view.dispatch(
    editor.state.tr.setSelection(
      TextSelection.create(editor.state.doc, startOf(id) + offset)
    )
  );
const caret = () => {
  const { $head } = editor.state.selection;
  return [$head.parent.attrs.id, $head.parentOffset];
};

describe('the caret stays in its line at every step', () => {
  const nested = (first: string, last: string): JSONContent[] => [
    line('top', first),
    block(
      'columnList',
      'columns',
      block('column', 'left', line('a', first), line('mine'), line('b', last)),
      block(
        'column',
        'right',
        block('toggle', 'toggle', line('title', last), line('c', first))
      )
    ),
    line('end', last),
  ];
  it.each([
    [
      'at the top',
      [line('a'), line('mine'), line('b')],
      [line('new'), line('a', 'more'), line('mine'), line('c'), line('b')],
    ],
    ['in a column', nested('x', 'y'), nested('longer', 'other')],
    [
      'where the line is a heading of another color now',
      [line('a'), line('mine')],
      [
        line('a', 'more'),
        { ...line('mine'), attrs: { id: 'mine', indent: 1 } },
      ],
    ],
    [
      'after a line break',
      [
        line('a'),
        {
          ...line('mine'),
          content: [...text('m'), { type: 'hardBreak' }, ...text('ne')],
        },
      ],
      [
        line('b'),
        {
          ...line('mine'),
          content: [...text('m'), { type: 'hardBreak' }, ...text('ne')],
        },
      ],
    ],
  ] as [string, JSONContent[], JSONContent[]][])('%s', (_, before, after) => {
    open(before);
    select('mine', 3);
    const seen: unknown[] = [];
    editor.on('transaction', () => seen.push(caret()));
    show(after);
    expect(seen).toEqual([['mine', 3]]);
  });

  it('when someone else types in the same line', () => {
    open([line('mine', 'one two')]);
    select('mine', 4);
    show([line('mine', 'one two three')]);
    expect(caret()).toEqual(['mine', 4]);
    show([line('mine', 'and one two three')]);
    expect(caret()).toEqual(['mine', 8]);
  });

  it('when the block itself is selected', () => {
    open([line('a'), block('horizontalRule', 'rule'), line('b')]);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        NodeSelection.create(editor.state.doc, startOf('rule') - 1)
      )
    );
    show([line('a', 'x'), block('horizontalRule', 'rule'), line('b', 'y')]);
    const { selection } = editor.state;
    expect((selection as NodeSelection).node?.attrs.id).toBe('rule');
  });
});

it('is not an edit', () => {
  open([line('a')]);
  let edits = 0;
  editor.on('update', () => edits++);
  show([line('a', 'more')]);
  expect(edits).toBe(0);
});

it('shows any other body, wherever the caret is', () => {
  let seed = 7;
  const pick = (count: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return Math.floor((seed / 2147483648) * count);
  };
  const some = <T>(least: number, most: number, make: () => T) =>
    Array.from({ length: least + pick(most - least + 1) }, make);
  let ids = new Set<string>();
  // Few names, so that the same block often is in both, in another place too.
  const name = (type: string) => {
    let id = `${type}${pick(9)}`;
    while (ids.has(id)) id += 'x';
    ids.add(id);
    return id;
  };
  const makeLine = (): JSONContent => ({
    ...line(name('p'), ['', 'a', 'aa', 'aaa', 'aba', 'baa'][pick(6)]!),
    type: pick(5) ? 'paragraph' : 'heading1',
  });
  const paragraph = () => ({ ...makeLine(), type: 'paragraph' });
  const make = (depth: number): JSONContent => {
    const kind = depth > 2 ? 0 : pick(9);
    const inner = () => make(depth + 1);
    if (kind === 1) return block('horizontalRule', name('r'));
    if (kind === 2)
      return block('toggle', name('t'), paragraph(), ...some(0, 2, inner));
    if (kind === 3)
      return block(
        'bulletList',
        name('u'),
        ...some(1, 3, () => block('listItem', name('i'), paragraph()))
      );
    if (kind === 4 && depth === 0)
      return block(
        'columnList',
        name('l'),
        ...some(2, 3, () => block('column', name('c'), ...some(1, 2, makeLine)))
      );
    if (kind === 5 && depth === 0) {
      const wide = 1 + pick(2);
      return block(
        'table',
        name('b'),
        ...some(1, 3, () =>
          block(
            'tableRow',
            name('w'),
            ...Array.from({ length: wide }, () =>
              block('tableCell', name('d'), paragraph())
            )
          )
        )
      );
    }
    return makeLine();
  };
  const makeBody = () => {
    ids = new Set();
    return [...some(1, 5, () => make(0)), paragraph()];
  };
  open(makeBody());
  for (let round = 0; round < 1500; round++) {
    const size = editor.state.doc.content.size;
    const place = editor.state.doc.resolve(pick(size + 1));
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.near(place))
    );
    show(makeBody());
    editor.state.selection.$from.doc.check();
  }
});
