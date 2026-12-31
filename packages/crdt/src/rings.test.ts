/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';

import { richTextContentSchema as schema } from '@colanode/core';

import { YDoc } from './index';

const PAGE = 'page';
type Blocks = Record<string, any>;

const block = (
  id: string,
  parentId: string,
  type = 'blockquote',
  more: object = {}
) => ({ id, type, parentId, index: 'a1', ...more });
const text = (id: string, parentId: string) =>
  block(id, parentId, 'paragraph', { content: [{ type: 'text', text: id }] });
const quote = (id: string) => [block(id, PAGE), text(`in ${id}`, id)];
const columns = (id: string) => [
  block(id, PAGE, 'columnList'),
  block(`${id}1`, id, 'column'),
  block(`${id}2`, id, 'column', { index: 'a2' }),
  text(`in ${id}1`, `${id}1`),
  text(`in ${id}2`, `${id}2`),
];

const read = (doc: YDoc) => doc.getObject<{ blocks: Blocks }>().blocks;
const save = (doc: YDoc, blocks: Blocks) =>
  doc.update(schema, { type: 'rich_text', blocks });
const move = (id: string, parentId: string) => (blocks: Blocks) => ({
  ...blocks,
  [id]: { ...blocks[id], parentId },
});

/** The page as it is shown: what stands on it, and in that, each in its order. */
const shown = (blocks: Blocks, parentId = PAGE): any[] =>
  Object.values(blocks)
    .filter((item) => item.parentId === parentId)
    .sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0))
    .map((item) => {
      const inner = shown(blocks, item.id);
      return inner.length > 0 ? { [item.id]: inner } : item.id;
    });

/** Everyone makes one change at once, and hears of the others in an own order. */
const meet = (
  items: { id: string }[],
  ...changes: ((blocks: Blocks) => Blocks)[]
) => {
  const base = new YDoc(null, PAGE);
  save(base, Object.fromEntries(items.map((item) => [item.id, item])));
  const devices = changes.map((change) => {
    const doc = new YDoc(base.getState(), PAGE);
    return { doc, update: save(doc, change(read(doc)))! };
  });
  devices.forEach(({ doc }, at) => {
    const others = devices.filter((_, other) => other !== at);
    if (at % 2) others.reverse();
    for (const { update } of others) doc.applyUpdate(update);
  });
  const docs = devices.map(({ doc }) => doc);
  docs.push(new YDoc(docs[0]!.getState(), PAGE));
  for (const doc of docs)
    expect(shown(read(doc))).toEqual(shown(read(docs[0]!)));
  return docs;
};

describe('blocks moved into each other', () => {
  it('shows two of them, one inside the other', () => {
    const [doc] = meet(
      [...quote('c'), ...quote('d')],
      move('c', 'd'),
      move('d', 'c')
    );
    expect(shown(read(doc!))).toEqual([{ c: [{ d: ['in d'] }, 'in c'] }]);
  });

  it('shows three of them', () => {
    const [doc] = meet(
      [...quote('c'), ...quote('d'), ...quote('e'), text('rest', PAGE)],
      move('c', 'd'),
      move('d', 'e'),
      move('e', 'c')
    );
    expect(shown(read(doc!))).toEqual([
      { c: [{ e: [{ d: ['in d'] }, 'in e'] }, 'in c'] },
      'rest',
    ]);
  });

  it('shows two such rings, and what hangs on them', () => {
    const [doc] = meet(
      ['c', 'd', 'e', 'f', 'g'].flatMap(quote),
      (blocks) => move('c', 'd')(move('e', 'f')(blocks)),
      (blocks) => move('d', 'c')(move('f', 'e')(blocks)),
      move('g', 'd')
    );
    expect(shown(read(doc!))).toEqual([
      { c: [{ d: [{ g: ['in g'] }, 'in d'] }, 'in c'] },
      { e: [{ f: ['in f'] }, 'in e'] },
    ]);
  });

  it('puts no column on the page by itself', () => {
    // The columns have the ids that sort first.
    const [doc] = meet(
      [...columns('b'), ...columns('a')],
      move('b', 'a1'),
      move('a', 'b1')
    );
    const blocks = read(doc!);
    expect(shown(blocks)).toEqual([
      {
        a: [
          { a1: [{ b: [{ b1: ['in b1'] }, { b2: ['in b2'] }] }, 'in a1'] },
          { a2: ['in a2'] },
        ],
      },
    ]);
    const inner = meet(
      [
        block('z', PAGE, 'columnList'),
        block('a', 'z', 'column'),
        block('b', 'z', 'column'),
        ...quote('y'),
      ],
      move('z', 'y'),
      move('y', 'a')
    );
    expect(shown(read(inner[0]!))).toEqual([
      { y: ['in y', { z: ['a', 'b'] }] },
    ]);
  });

  it('keeps a database in them', () => {
    const [doc] = meet(
      [...quote('c'), ...quote('d'), block('db', 'd', 'database')],
      move('c', 'd'),
      move('d', 'c')
    );
    expect(shown(read(doc!))).toEqual([{ c: [{ d: ['db', 'in d'] }, 'in c'] }]);
  });

  it('writes nothing by reading, and stores what is shown with the next edit', () => {
    const docs = meet(
      [...quote('c'), ...quote('d')],
      move('c', 'd'),
      move('d', 'c')
    );
    for (const doc of docs) {
      const before = doc.getState();
      read(doc);
      expect(doc.getState()).toEqual(before);
    }
    // Two of them write at once.
    const [a, b] = docs as [YDoc, YDoc];
    const add = (doc: YDoc, id: string) =>
      save(doc, { ...read(doc), [id]: text(id, PAGE) })!;
    const [fromA, fromB] = [add(a, 'x'), add(b, 'y')];
    a.applyUpdate(fromB);
    b.applyUpdate(fromA);
    const after = [{ c: [{ d: ['in d'] }, 'in c'] }, 'x', 'y'];
    expect(shown(read(a))).toEqual(after);
    expect(shown(read(b))).toEqual(after);
    // Now it reads so without the rule too.
    expect(shown(read(new YDoc(a.getState())))).toEqual(after);
  });

  it('shows them when only the text of one was deleted meanwhile', () => {
    const [doc] = meet(
      [...quote('c'), ...quote('d')],
      move('c', 'd'),
      move('d', 'c'),
      ({ c: _c, d: _d, 'in c': _in, ...rest }) => rest
    );
    expect(shown(read(doc!))).toEqual([{ c: [{ d: ['in d'] }] }]);
  });
});

it('shows blocks that two people put in one place in one order', () => {
  const add = (id: string) => (blocks: Blocks) => ({
    ...blocks,
    [id]: text(id, PAGE),
  });
  const docs = meet([], add('y'), add('x'), add('z'));
  expect(shown(read(docs[0]!))).toEqual(['x', 'y', 'z']);
});
