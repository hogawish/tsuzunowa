/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { z } from 'zod/v4';

import {
  databaseViewAttributesSchema,
  pageAttributesSchema,
  recordAttributesSchema,
  richTextContentSchema,
  spaceAttributesSchema,
} from '@colanode/core';

import { mergeUpdates, YDoc } from './index';

// Which of two writers Yjs prefers depends on their random ids.
const ROUNDS = 12;

const block = (id: string, text?: string, more: object = {}) => ({
  id,
  type: 'paragraph',
  parentId: 'page',
  index: 'a0',
  ...(text && { content: [{ type: 'text', text }] }),
  ...more,
});
const body = (...blocks: { id: string }[]) => ({
  type: 'rich_text' as const,
  blocks: Object.fromEntries(blocks.map((item) => [item.id, item])),
});

const ordered = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(ordered)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, item]) => [key, ordered(item)])
        )
      : value;

/**
 * Two devices that start from the same place and write before they hear of
 * each other. Both, the server and someone who comes later end up alike.
 */
const meet = (
  schema: z.ZodObject,
  start: object | null,
  one: object,
  two: object,
  check: (result: any) => void
) => {
  for (let round = 0; round < ROUNDS; round++) {
    const base = new YDoc();
    if (start) base.update(schema, start);
    const state = base.getState();
    const a = new YDoc(state);
    const b = new YDoc(state);
    const fromA = a.update(schema, one)!;
    const fromB = b.update(schema, two)!;
    a.applyUpdate(fromB);
    b.applyUpdate(fromA);
    const server = new YDoc(state);
    server.applyUpdate(fromB);
    server.applyUpdate(fromA);
    const later = new YDoc(mergeUpdates([fromA, state, fromB]));

    const result = ordered(a.getObject());
    expect(ordered(b.getObject())).toEqual(result);
    expect(ordered(server.getObject())).toEqual(result);
    expect(ordered(later.getObject())).toEqual(result);
    check(result);
  }
};

describe('two people write something for the first time', () => {
  it('keeps the paragraphs of both on a page that was never saved', () => {
    meet(
      richTextContentSchema,
      null,
      body(block('a', 'from A')),
      body(block('b', 'from B')),
      (result) =>
        expect(result.blocks).toMatchObject({
          a: { content: [{ text: 'from A' }] },
          b: { content: [{ text: 'from B' }] },
        })
    );
  });

  it('keeps what both type in one empty paragraph', () => {
    meet(
      richTextContentSchema,
      body(block('a')),
      body(block('a', 'from A')),
      body(block('a', 'from B')),
      (result) =>
        expect(['from Afrom B', 'from Bfrom A']).toContain(
          result.blocks.a.content.map((leaf: any) => leaf.text).join('')
        )
    );
  });

  it('keeps the color of one and the alignment of the other', () => {
    meet(
      richTextContentSchema,
      body(block('a', 'x')),
      body(block('a', 'x', { attrs: { blockBackground: 'red' } })),
      body(block('a', 'x', { attrs: { textAlign: 'center' } })),
      (result) =>
        expect(result.blocks.a.attrs).toEqual({
          blockBackground: 'red',
          textAlign: 'center',
        })
    );
  });

  it('keeps both values in a new row', () => {
    const row = (fields: object) => ({
      type: 'record',
      parentId: 'db',
      databaseId: 'db',
      name: 'Row',
      fields,
    });
    const a = { type: 'number', value: 1 };
    const b = { type: 'text', value: 'two' };
    meet(recordAttributesSchema, row({}), row({ a }), row({ b }), (result) =>
      expect(result.fields).toEqual({ a, b })
    );
  });

  it('keeps every setting of a view that had none', () => {
    const view = (more: object) => ({
      type: 'database_view',
      parentId: 'db',
      name: 'View',
      layout: 'table',
      index: 'a0',
      ...more,
    });
    meet(
      databaseViewAttributesSchema,
      view({}),
      view({
        fields: { f: { id: 'f', width: 200 } },
        sorts: { s: { id: 's', fieldId: 'f', direction: 'asc' } },
        canvas: { positions: { one: { x: 1, y: 1 } } },
        timeline: { startFieldId: 'f' },
      }),
      view({
        fields: { f: { id: 'f', display: false }, g: { id: 'g', width: 9 } },
        sorts: { t: { id: 't', fieldId: 'g', direction: 'desc' } },
        canvas: { positions: { two: { x: 2, y: 2 } } },
        timeline: { scale: 'week' },
      }),
      (result) => {
        expect(result.fields).toEqual({
          f: { id: 'f', width: 200, display: false },
          g: { id: 'g', width: 9 },
        });
        expect(Object.keys(result.sorts)).toEqual(['s', 't']);
        expect(Object.keys(result.canvas.positions)).toEqual(['one', 'two']);
        expect(result.timeline).toEqual({ startFieldId: 'f', scale: 'week' });
      }
    );
  });

  it('keeps the first settings of a space and of a page from both', () => {
    const space = (more: object) => ({
      type: 'space',
      name: 'Space',
      visibility: 'private',
      collaborators: { me: 'admin' },
      ...more,
    });
    meet(
      spaceAttributesSchema,
      space({}),
      space({ children: { one: { id: 'one', index: 'a0' } } }),
      space({ children: { two: { id: 'two', index: 'a1' } } }),
      (result) => expect(Object.keys(result.children)).toEqual(['one', 'two'])
    );
    const page = (metadata?: object) => ({
      type: 'page',
      name: 'Page',
      parentId: 'space',
      ...(metadata && { metadata }),
    });
    meet(
      pageAttributesSchema,
      page(),
      page({ one: '1' }),
      page({ two: '2' }),
      (result) => expect(result.metadata).toEqual({ one: '1', two: '2' })
    );
  });

  it('keeps both when what was there had been taken away before', () => {
    const start = new YDoc();
    start.update(
      richTextContentSchema,
      body(block('a', 'x', { attrs: { textAlign: 'right' } }))
    );
    start.update(richTextContentSchema, body(block('a', 'x')));
    const state = start.getState();
    for (let round = 0; round < ROUNDS; round++) {
      const a = new YDoc(state);
      const b = new YDoc(state);
      const update = b.update(
        richTextContentSchema,
        body(block('a', 'x', { attrs: { textAlign: 'center' } }))
      )!;
      a.update(
        richTextContentSchema,
        body(block('a', 'x', { attrs: { blockBackground: 'red' } }))
      );
      a.applyUpdate(update);
      expect(a.getObject<any>().blocks.a.attrs).toEqual({
        blockBackground: 'red',
        textAlign: 'center',
      });
    }
  });
});

describe('what is written alike', () => {
  const structs = (update: Uint8Array) =>
    Y.decodeUpdate(update).structs.map((struct) => ({
      client: struct.id.client,
      clock: struct.id.clock,
      made:
        struct instanceof Y.Item
          ? [
              struct.content.constructor.name,
              (struct.content as { type?: object }).type?.constructor.name,
            ]
          : null,
    }));
  // The ids that Yjs gives a device have 32 bits.
  const shared = (update: Uint8Array) =>
    structs(update).filter(({ client }) => client >= 2 ** 32);

  it('is one empty container under each id, and never anything else', () => {
    const update = new YDoc().update(
      richTextContentSchema,
      body(block('a', 'x', { attrs: { textAlign: 'left' } }), block('b', 'y'))
    )!;
    const parts = shared(update);
    expect(parts.length).toBeGreaterThan(0);
    for (const part of parts) {
      expect(part.clock).toBe(0);
      expect(part.made?.[0]).toBe('ContentType');
    }
    expect(new Set(parts.map(({ client }) => client)).size).toBe(parts.length);
  });

  // An id stands for its content on every device that has it, so a later
  // version has to make the same ones.
  it('does not change from one version to the next', () => {
    const update = new YDoc().update(richTextContentSchema, body())!;
    expect(shared(update)).toEqual([
      { client: 3105722506554143, clock: 0, made: ['ContentType', 'YMap'] },
    ]);
  });

  it('is not made again, nor for a body that has its containers', () => {
    const doc = new YDoc();
    doc.update(richTextContentSchema, body(block('a', 'x')));
    const update = doc.update(
      richTextContentSchema,
      body(block('a', 'xy'), block('b', 'new'))
    )!;
    expect(shared(update)).toEqual([]);
  });

  it('is not undone, with what someone else wrote in it', () => {
    const a = new YDoc();
    const b = new YDoc();
    const first = a.update(richTextContentSchema, body(block('a', 'from A')))!;
    a.applyUpdate(b.update(richTextContentSchema, body(block('b', 'from B')))!);
    b.applyUpdate(first);
    b.applyUpdate(a.undo()!);
    expect(Object.keys(b.getObject<any>().blocks)).toEqual(['b']);
  });

  it('leaves the sorts of a view in the order they were made in', () => {
    const ids = ['d', 'a', 'c', 'b', 'f', 'e'];
    const doc = new YDoc();
    doc.update(databaseViewAttributesSchema, {
      type: 'database_view',
      parentId: 'db',
      name: 'View',
      layout: 'table',
      index: 'a0',
      sorts: Object.fromEntries(
        ids.map((id) => [id, { id, fieldId: id, direction: 'asc' }])
      ),
    });
    const { sorts } = new YDoc(doc.getState()).getObject<any>();
    expect(Object.keys(sorts)).toEqual(ids);
  });

  it('does not leave a new paragraph behind when that is undone', () => {
    const doc = new YDoc();
    doc.update(richTextContentSchema, body(), { undoable: false });
    doc.update(richTextContentSchema, body(block('a', 'x')));
    doc.undo();
    expect(doc.getObject()).toEqual(body());
    doc.redo();
    expect(doc.getObject()).toEqual(body(block('a', 'x')));
  });
});
