/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import {
  BODY_FORM,
  blockTypeForms,
  EditorNodeTypes,
  richTextContentSchema as schema,
} from '@colanode/core';

import { holdsBlockText, YDoc } from './index';

const text = (value: string, ...marks: string[]) => ({
  type: 'text',
  text: value,
  ...(marks.length > 0 && { marks: marks.map((type) => ({ type })) }),
});
const block = (
  id: string,
  content: string | any[] = '',
  more: object = {}
) => ({
  id,
  type: 'paragraph',
  parentId: 'page',
  index: 'a1',
  ...(content.length > 0 && {
    content: typeof content === 'string' ? [text(content)] : content,
  }),
  ...more,
});
const body = (...blocks: any[]) => ({
  type: 'rich_text' as const,
  blocks: Object.fromEntries(blocks.map((item) => [item.id, item])),
});
const read = (doc: YDoc) => doc.getObject<any>().blocks;
const plain = (item: any) =>
  (item?.content ?? [])
    .map((leaf: any) => leaf.text ?? `<${leaf.type}>`)
    .join('');

/** A body as the versions before stored it: its texts are lists. */
const stored = (value: any) => {
  const doc = new Y.Doc();
  const toShared = (item: any): any => {
    if (Array.isArray(item)) return Y.Array.from(item.map(toShared));
    if (!item || typeof item !== 'object') return item;
    return new Y.Map(
      Object.entries(item).map(([key, inner]) => [key, toShared(inner)])
    );
  };
  doc.transact(() => {
    for (const [key, item] of Object.entries(value))
      doc.getMap('object').set(key, toShared(item));
  });
  return Y.encodeStateAsUpdate(doc);
};

/** An edit by such a version, which writes the list of a block anew. */
const olderEdit = (state: Uint8Array, write: (blocks: Y.Map<any>) => void) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const before = Y.encodeStateVector(doc);
  doc.transact(() => write(doc.getMap<any>('object').get('blocks')));
  return Y.encodeStateAsUpdate(doc, before);
};
const olderContent = (value: string) =>
  Y.Array.from([
    new Y.Map(Object.entries({ type: 'text', text: value }) as [string, any][]),
  ]);

const meet = (
  state: Uint8Array,
  one: (blocks: any) => any,
  two: (blocks: any) => any
) => {
  const results = Array.from({ length: 10 }, () => {
    const [a, b, server] = [new YDoc(state), new YDoc(state), new YDoc(state)];
    const fromA = a.update(schema, {
      type: 'rich_text',
      blocks: one(read(a)),
    })!;
    const fromB = b.update(schema, {
      type: 'rich_text',
      blocks: two(read(b)),
    })!;
    a.applyUpdate(fromB);
    b.applyUpdate(fromA);
    server.applyUpdate(fromB);
    server.applyUpdate(fromA);
    // Twice changes nothing.
    server.applyUpdate(fromA);
    expect(b.getObject()).toEqual(a.getObject());
    expect(server.getObject()).toEqual(a.getObject());
    expect(new YDoc(server.getState()).getObject()).toEqual(a.getObject());
    return read(a);
  });
  return results;
};
const write = (id: string, content: string | any[]) => (blocks: any) => ({
  ...blocks,
  [id]: {
    ...blocks[id],
    content: typeof content === 'string' ? [text(content)] : content,
  },
});
const without = (id: string) => (blocks: any) =>
  Object.fromEntries(Object.entries(blocks).filter(([key]) => key !== id));

const fresh = (value: any) => {
  const doc = new YDoc();
  doc.update(schema, value);
  return doc.getState();
};

describe.each([
  ['stored as a list', stored],
  ['stored as a text', fresh],
])('two people in one paragraph %s', (_, make) => {
  const state = make(body(block('a', 'hello world'), block('b', 'second')));

  it('keeps what both write', () => {
    for (const blocks of meet(
      state,
      write('a', 'AAA hello world'),
      write('a', 'hello world BBB')
    ))
      expect(plain(blocks.a)).toBe('AAA hello world BBB');
  });

  it('keeps the mark of one and the words of the other', () => {
    for (const blocks of meet(
      state,
      write('a', [text('hello '), text('world', 'bold')]),
      write('a', 'hey hello world')
    ))
      expect(blocks.a.content).toEqual([
        text('hey hello '),
        text('world', 'bold'),
      ]);
  });

  it('shows a paragraph that was deleted while someone wrote in it', () => {
    for (const blocks of meet(state, without('b'), write('b', 'second!!')))
      expect(plain(blocks.b)).toBe('!!');
  });

  it('deletes a paragraph that nobody wrote in', () => {
    for (const blocks of meet(state, without('b'), write('a', 'hello')))
      expect(Object.keys(blocks)).toEqual(['a']);
  });
});

describe('a body', () => {
  it('reads back what was written, with embeds and marks', () => {
    const value = body(
      block('a', [
        text('one ', 'bold', 'italic'),
        { type: 'hardBreak' },
        { type: 'mention', attrs: { id: 'm', target: 't' } },
        text(' two'),
      ])
    );
    const doc = new YDoc(fresh(value));
    expect(plain(read(doc).a)).toBe('one <hardBreak><mention> two');
    expect(doc.update(schema, doc.getObject())).toBeNull();
  });

  it('leaves blocks that do not change in the form they have', () => {
    const doc = new YDoc(stored(body(block('a', 'one'), block('b', 'two'))));
    const update = doc.update(schema, {
      ...doc.getObject<any>(),
      blocks: write('a', 'one!')(read(doc)),
    })!;
    expect(holdsBlockText(update)).toBe(true);
    const inner = new Y.Doc();
    Y.applyUpdate(inner, doc.getState());
    const blocks = inner.getMap<any>('object').get('blocks');
    expect(blocks.get('a').get('content')).toBeInstanceOf(Y.Text);
    expect(blocks.get('b').get('content')).toBeInstanceOf(Y.Array);
  });

  it('replaces a long text with little in common in a moment', () => {
    const make = (step: number) =>
      Array.from({ length: 40_000 }, (_, at) =>
        String.fromCharCode(97 + ((at * step + ((at * at) % 7)) % 26))
      ).join('');
    const doc = new YDoc(fresh(body(block('a', make(3)))));
    const started = performance.now();
    doc.update(schema, body(block('a', make(11))));
    expect(performance.now() - started).toBeLessThan(3000);
    expect(plain(read(doc).a)).toBe(make(11));
  });

  it('undoes only what was written here', () => {
    const state = stored(body(block('a', 'hello')));
    const [a, b] = [new YDoc(state), new YDoc(state)];
    const fromA = a.update(schema, body(block('a', 'AAA hello')))!;
    b.applyUpdate(fromA);
    a.applyUpdate(b.update(schema, body(block('a', 'AAA hello BBB')))!);
    b.applyUpdate(a.undo()!);
    expect(plain(read(a).a)).toBe('hello BBB');
    expect(read(b)).toEqual(read(a));
    b.applyUpdate(a.redo()!);
    expect(plain(read(a).a)).toBe('AAA hello BBB');
    expect(read(b)).toEqual(read(a));
  });

  it('finds the place of the caret after others wrote and deleted', () => {
    const state = fresh(body(block('a', 'hello world')));
    const [a, b] = [new YDoc(state), new YDoc(state)];
    const caret = a.trackPlace('a', 5)!;
    const start = a.trackPlace('a', 0)!;
    a.applyUpdate(b.update(schema, body(block('a', 'XX hello! world')))!);
    expect([start(), caret()]).toEqual([0, 8]);
    a.applyUpdate(b.update(schema, body(block('a', 'XX world')))!);
    expect(caret()).toBe(3);
  });

  // Yjs would otherwise change a received text here and tell nobody. This fails
  // when an update of Yjs renames what `YDoc` sets to prevent it.
  it('writes nothing of its own when it receives marks', () => {
    const state = fresh(body(block('a', 'hello world')));
    const [a, b] = [new YDoc(state), new YDoc(state)];
    const fromA = a.update(
      schema,
      body(block('a', [text('hello world', 'bold')]))
    )!;
    const fromB = b.update(
      schema,
      body(block('a', [text('hello', 'bold'), text(' world')]))
    )!;
    a.applyUpdate(fromB);
    b.applyUpdate(fromA);
    expect(Y.encodeStateVectorFromUpdate(a.getState())).toEqual(
      Y.encodeStateVectorFromUpdate(b.getState())
    );
    expect(Y.decodeUpdate(a.getState()).ds).toEqual(
      Y.decodeUpdate(b.getState()).ds
    );
  });
});

describe('an edit by an app that cannot show what is there', () => {
  const list = stored(body(block('a', 'hello'), block('b', 'second')));
  const switched = () => {
    const doc = new YDoc(list);
    doc.update(schema, body(block('a', 'hello new'), block('b', 'second')));
    return doc.getState();
  };

  it('names every kind of block', () => {
    for (const type of Object.values(EditorNodeTypes))
      expect(blockTypeForms).toHaveProperty(type);
    expect(Math.max(...Object.values(blockTypeForms))).toBeLessThanOrEqual(
      BODY_FORM
    );
  });

  it('is applied while nothing has the new form', () => {
    const edit = olderEdit(list, (blocks) =>
      blocks.get('a').set('content', olderContent('old'))
    );
    const doc = new YDoc(list);
    expect(doc.applyEdit(edit)).toBe('applied');
    expect(plain(read(doc).a)).toBe('old');
  });

  it('is applied to the blocks it can show', () => {
    const state = switched();
    const doc = new YDoc(state);
    const edit = olderEdit(state, (blocks) =>
      blocks.get('b').set('content', olderContent('old'))
    );
    expect(doc.applyEdit(edit)).toBe('applied');
    expect(plain(read(doc).a)).toBe('hello new');
    expect(plain(read(doc).b)).toBe('old');
  });

  it('waits when it writes over a text', () => {
    const state = switched();
    const over = olderEdit(state, (blocks) =>
      blocks.get('a').set('content', olderContent('old'))
    );
    expect(new YDoc(state).applyEdit(over)).toBe('wait');
    expect(new YDoc(state).applyEdit(over, BODY_FORM)).toBe('applied');
  });

  it('waits when it deletes a block with a text, or all of them', () => {
    const state = switched();
    expect(
      new YDoc(state).applyEdit(
        olderEdit(state, (blocks) => blocks.delete('a'))
      )
    ).toBe('wait');
  });

  it('waits when it was made in the list that became a text', () => {
    // Made before the text arrived, so it writes in what is gone by now.
    const edit = olderEdit(list, (blocks) =>
      blocks.get('a').get('content').get(0).set('text', 'hello old')
    );
    expect(new YDoc(switched()).applyEdit(edit)).toBe('wait');
  });

  it('is refused on a page that it showed as empty', () => {
    const state = stored(
      body(block('a', [{ type: 'text', text: '' }]), block('b', 'second'))
    );
    const edit = olderEdit(state, (blocks) => blocks.delete('a'));
    expect(new YDoc(state).applyEdit(edit)).toBe('refused');
  });

  it('can be told from the changes that it can read', () => {
    expect(holdsBlockText(list)).toBe(false);
    expect(
      holdsBlockText(
        olderEdit(list, (blocks) =>
          blocks.get('a').set('content', olderContent('old'))
        )
      )
    ).toBe(false);
    expect(holdsBlockText(switched())).toBe(true);
    const doc = new YDoc(list);
    expect(
      holdsBlockText(doc.update(schema, body(block('b', 'second')))!)
    ).toBe(true);
  });
});
