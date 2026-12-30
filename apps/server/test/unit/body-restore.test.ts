import { expect, it } from 'vitest';

import type { Block } from '@colanode/core';
import { restoreBlocks } from '@colanode/server/lib/body-restore';

type Blocks = Record<string, Block>;

/** `id: [type, parent, index, text]` */
const body = (
  blocks: Record<string, [string, string, string, string?]>
): Blocks =>
  Object.fromEntries(
    Object.entries(blocks).map(([id, [type, parentId, index, text]]) => [
      id,
      {
        id,
        type,
        parentId,
        index,
        ...(text !== undefined && { content: [{ type: 'text', text }] }),
      },
    ])
  );
/** The body as nested lists of texts and types, the way it is read. */
const outline = (blocks: Blocks, parentId = 'doc'): unknown[] =>
  Object.values(blocks)
    .filter((block) => block.parentId === parentId)
    .sort((a, b) => (a.index < b.index ? -1 : 1))
    .map((block) =>
      block.type === 'paragraph'
        ? (block.content?.[0]?.text ?? '')
        : { [block.type]: outline(blocks, block.id) }
    );
const restore = (current: Blocks, before: Blocks, after: Blocks) =>
  outline(restoreBlocks('doc', current, before, after));

const a = ['paragraph', 'doc', 'a0', 'a'] as const;
const b = ['paragraph', 'doc', 'a1', 'b'] as const;
const c = ['paragraph', 'doc', 'a2', 'c'] as const;
const list = {
  list: ['bulletList', 'doc', 'a1'],
  item1: ['listItem', 'list', 'a0'],
  text1: ['paragraph', 'item1', 'a0', 'one'],
  item2: ['listItem', 'list', 'a1'],
  text2: ['paragraph', 'item2', 'a0', 'two'],
} as const;
const make = (blocks: Record<string, readonly unknown[]>) =>
  body(blocks as never);

it('gives a removed block a place beside one that took its own', () => {
  expect(
    restore(
      make({ a, c, x: ['paragraph', 'doc', 'a1', 'x'] }),
      make({ a, b, c }),
      make({ a, c })
    )
  ).toEqual(['a', 'x', 'b', 'c']);
});

it('puts a block that was moved back, with what it says now', () => {
  expect(
    restore(
      make({ a: ['paragraph', 'doc', 'a3', 'a, edited since'], b, c }),
      make({ a, b, c }),
      make({ a: ['paragraph', 'doc', 'a3', 'a'], b, c })
    )
  ).toEqual(['a, edited since', 'b', 'c']);
});

it('leaves a block where it was moved since, and restores its text', () => {
  expect(
    restore(
      make({ a: ['paragraph', 'doc', 'a3', 'new'], b, c }),
      make({ a, b, c }),
      make({ a: ['paragraph', 'doc', 'a0', 'new'], b, c })
    )
  ).toEqual(['b', 'c', 'a']);
});

it('puts a paragraph last when what it was in is gone', () => {
  const quote = ['blockquote', 'doc', 'a0'];
  const inside = ['paragraph', 'quote', 'a0', 'inside'];
  const other = ['paragraph', 'quote', 'a1', 'other'];
  expect(
    restore(
      make({ b, c }),
      make({ quote, inside, other, b, c }),
      make({ quote, other, b, c })
    )
  ).toEqual(['b', 'c', 'inside']);
});

it('brings the list back for an item whose list is gone', () => {
  const { item2: _item, text2: _text, ...one } = list;
  expect(
    restore(make({ a, c }), make({ a, ...list, c }), make({ a, ...one, c }))
  ).toEqual(['a', { bulletList: [{ listItem: ['two'] }] }, 'c']);
});

it('keeps what others wrote inside of something that was added', () => {
  const others = {
    item3: ['listItem', 'list', 'a2'],
    text3: ['paragraph', 'item3', 'a0', 'three'],
  };
  expect(
    restore(make({ a, ...list, ...others }), make({ a }), make({ a, ...list }))
  ).toEqual(['a', { bulletList: [{ listItem: ['three'] }] }]);
  expect(
    restore(
      make({ a, ...list, more: ['paragraph', 'item1', 'a1', 'more'] }),
      make({ a }),
      make({ a, ...list })
    )
  ).toEqual(['a', { bulletList: [{ listItem: ['one', 'more'] }] }]);
  expect(
    restore(make({ a, ...list }), make({ a }), make({ a, ...list }))
  ).toEqual(['a']);
});

it('leaves no list without items and no item without text', () => {
  const { item1: _item, text1: _text, ...second } = list;
  const { item2: _item2, text2: _text2, ...first } = list;
  // The first item was deleted after the second was added.
  expect(
    restore(make({ a, ...second }), make({ a, ...first }), make({ a, ...list }))
  ).toEqual(['a']);
  const { text1: _old, ...bare } = first;
  const added = ['paragraph', 'item1', 'a1', 'more'];
  expect(
    restore(
      make({ a, ...bare, added }),
      make({ a, ...first }),
      make({ a, ...first, added })
    )
  ).toEqual(['a', { bulletList: [{ listItem: [''] }] }]);
});

it('does not turn a block into text that holds what others wrote', () => {
  const toggle = ['toggle', 'doc', 'a0'];
  const title = ['paragraph', 'a', 'a0', 'title'];
  const inside = ['paragraph', 'a', 'a1', 'inside'];
  expect(
    restore(
      make({ a: toggle, title, inside }),
      make({ a }),
      make({ a: toggle, title })
    )
  ).toEqual([{ toggle: ['title', 'inside'] }]);
});

it('does not move a block into something that is inside of it now', () => {
  const inner = ['blockquote', 'outer', 'a0'];
  const result = restoreBlocks(
    'doc',
    make({
      outer: ['blockquote', 'doc', 'a0'],
      inner,
      a: ['paragraph', 'inner', 'a0', 'a'],
    }),
    make({
      inner: ['blockquote', 'doc', 'a0'],
      outer: ['blockquote', 'inner', 'a0'],
      a: ['paragraph', 'inner', 'a1', 'a'],
    }),
    make({
      inner: ['blockquote', 'doc', 'a0'],
      outer: ['blockquote', 'doc', 'a1'],
      a: ['paragraph', 'inner', 'a1', 'a'],
    })
  );
  expect(outline(result)).toEqual([{ blockquote: [{ blockquote: ['a'] }] }]);
});
