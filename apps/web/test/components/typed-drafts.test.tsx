import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalPageNode } from '@colanode/client/types';
import type { NumberFieldAttributes, NumberFieldValue } from '@colanode/core';
import { PageContainer } from '@colanode/ui/components/pages/page-container';
import { RecordNumberValue } from '@colanode/ui/components/records/values/record-number-value';

const stored = vi.hoisted(() => ({
  name: 'Title',
  count: { type: 'number', value: 5 } as NumberFieldValue | null,
  writes: 0,
}));
vi.mock('@colanode/ui/hooks/use-kept-values', () => ({
  useKeptValues: () => [],
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    collections: {
      nodes: {
        has: () => true,
        update: (_: string, change: (node: object) => void) => {
          const node = { type: 'page', name: stored.name };
          change(node);
          stored.name = node.name;
          stored.writes++;
        },
      },
    },
  }),
}));
vi.mock('@colanode/ui/contexts/record', () => ({
  useRecord: () => ({ canEdit: true }),
}));
vi.mock('@colanode/ui/hooks/use-record-field', () => ({
  useRecordField: () => ({
    value: stored.count,
    setValue: (value: NumberFieldValue) => {
      stored.count = value;
      stored.writes++;
    },
    clearValue: () => {
      stored.count = null;
      stored.writes++;
    },
  }),
}));
vi.mock('@colanode/ui/components/documents/document', () => ({
  Document: () => null,
}));

beforeEach(() => {
  Object.assign(stored, {
    name: 'Title',
    count: { type: 'number', value: 5 },
    writes: 0,
  });
});

const boxes = {
  title: {
    view: () => (
      <PageContainer
        page={{ id: 'page', type: 'page', name: stored.name } as LocalPageNode}
        role="editor"
      />
    ),
    typed: 'Title mine',
    read: () => stored.name,
    theirs: () => (stored.name = 'Their Title'),
    kept: 'Their Title mine',
  },
  number: {
    view: () => (
      <RecordNumberValue
        field={{ id: 'count', type: 'number' } as NumberFieldAttributes}
      />
    ),
    typed: '59',
    read: () => stored.count?.value,
    theirs: () => (stored.count = { type: 'number', value: 70 }),
    kept: 70,
  },
};
const leave = () =>
  act(() => {
    window.dispatchEvent(new Event('beforeunload'));
    window.dispatchEvent(new Event('pagehide'));
  });

for (const [name, { view, typed, read, theirs, kept }] of Object.entries(
  boxes
)) {
  const open = () => {
    const rendered = render(view());
    const box = screen.getByRole<HTMLInputElement>('textbox');
    const type = () => {
      act(() => box.focus());
      fireEvent.change(box, { target: { value: typed } });
    };
    return { box, type, ...rendered, update: () => rendered.rerender(view()) };
  };

  it(`${name}: saves once when the page goes away`, () => {
    const { type } = open();
    type();
    expect(stored.writes).toBe(0);
    leave();
    expect(String(read())).toBe(typed);
    expect(stored.writes).toBe(1);
  });

  it(`${name}: saves when the box goes away`, () => {
    const { type, unmount } = open();
    type();
    unmount();
    expect(String(read())).toBe(typed);
  });

  it(`${name}: shows what others wrote after coming back`, () => {
    const { type, update, box } = open();
    type();
    leave();
    theirs();
    update();
    expect(box).toHaveValue(String(read()));
    const before = read();
    fireEvent.blur(box);
    expect(read()).toBe(before);
  });

  it(`${name}: keeps what others wrote while it was typed`, () => {
    const { type, update, box } = open();
    type();
    theirs();
    update();
    expect(box).toHaveValue(typed);
    fireEvent.blur(box);
    expect(read()).toBe(kept);
    update();
    expect(box).toHaveValue(String(kept));
  });

  it(`${name}: does not save a change nobody made`, () => {
    const { box } = open();
    fireEvent.change(box, { target: { value: typed } });
    expect(box).not.toHaveValue(typed);
    act(() => box.focus());
    act(() => box.blur());
    expect(stored.writes).toBe(0);
  });
}
