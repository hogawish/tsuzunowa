import { describe, expect, it } from 'vitest';

import {
  applyCanvasOperation,
  databaseViewAttributesSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  canvasConnectionPoints,
  moveCanvasPosition,
} from '@colanode/ui/lib/database-canvas';

describe('record canvas storage', () => {
  const initial = {
    type: 'database_view' as const,
    parentId: 'db',
    name: 'Canvas',
    layout: 'canvas' as const,
    index: 'a0',
    canvas: {
      positions: { a: { x: 80, y: 80 }, b: { x: 500, y: 80 } },
      connections: {},
    },
  };

  it('round-trips through the same CRDT used by node sync and preserves unrelated view settings', () => {
    const doc = new YDoc();
    const first = doc.update(databaseViewAttributesSchema, initial)!;
    const loaded = new YDoc(first);
    const next = {
      ...initial,
      canvas: applyCanvasOperation(initial.canvas, {
        action: 'connect',
        id: 'edge',
        connection: { source: 'a', target: 'b', label: 'レビュー待ち' },
      }),
    };
    const update = loaded.update(databaseViewAttributesSchema, next)!;
    doc.applyUpdate(update);
    expect(doc.getObject()).toEqual(next);
    expect(
      databaseViewAttributesSchema.parse({
        ...initial,
        layout: 'table',
        canvas: undefined,
      }).layout
    ).toBe('table');
  });

  it('merges moves of different cards without losing a connection or another card', () => {
    const seed = new YDoc();
    const state = seed.update(databaseViewAttributesSchema, initial)!;
    const first = new YDoc(state),
      second = new YDoc(state);
    const u1 = first.update(databaseViewAttributesSchema, {
      ...initial,
      canvas: applyCanvasOperation(initial.canvas, {
        action: 'move',
        recordId: 'a',
        position: { x: 200, y: 300 },
      }),
    })!;
    const u2 = second.update(databaseViewAttributesSchema, {
      ...initial,
      canvas: applyCanvasOperation(initial.canvas, {
        action: 'move',
        recordId: 'b',
        position: { x: 800, y: 400 },
      }),
    })!;
    first.applyUpdate(u2);
    second.applyUpdate(u1);
    expect(first.getObject()).toEqual(second.getObject());
    expect((first.getObject() as typeof initial).canvas.positions).toEqual({
      a: { x: 200, y: 300 },
      b: { x: 800, y: 400 },
    });
  });

  it('rejects invalid geometry, self connections and excessive labels', () => {
    for (const x of [NaN, Infinity, -1, 100001])
      expect(() =>
        applyCanvasOperation(
          {},
          { action: 'move', recordId: 'a', position: { x, y: 1 } }
        )
      ).toThrow();
    expect(() =>
      applyCanvasOperation(
        {},
        {
          action: 'connect',
          id: 'x',
          connection: { source: 'a', target: 'a', label: '' },
        }
      )
    ).toThrow();
    expect(() =>
      applyCanvasOperation(
        {},
        {
          action: 'connect',
          id: 'x',
          connection: { source: 'a', target: 'b', label: 'x'.repeat(201) },
        }
      )
    ).toThrow();
  });

  it('disconnects only the selected edge', () => {
    const current = {
      positions: initial.canvas.positions,
      connections: {
        a: { source: 'a', target: 'b', label: 'one' },
        b: { source: 'b', target: 'a', label: 'two' },
      },
    };
    const next = applyCanvasOperation(current, {
      action: 'disconnect',
      id: 'a',
    });
    expect(next.connections).toEqual({ b: current.connections.b });
    expect(next.positions).toEqual(current.positions);
  });

  it('uses world coordinates when dragging at a zoom level and clips lines to card edges', () => {
    expect(moveCanvasPosition({ x: 100, y: 100 }, 80, -80, 0.5)).toEqual({
      x: 260,
      y: 0,
    });
    expect(canvasConnectionPoints({ x: 0, y: 0 }, { x: 500, y: 0 })).toEqual({
      x1: 224,
      y1: 60,
      x2: 500,
      y2: 60,
    });
  });
});
