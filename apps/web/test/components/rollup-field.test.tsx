import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { FieldAttributes } from '@colanode/core';

import {
  mountDatabase,
  testRecord,
  testView,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

const archives = new Map<string, { rootId: string; at: string; by: string }>();
vi.mock('@colanode/ui/contexts/archives', () => ({
  useArchives: () => archives,
}));

afterEach(async () => {
  archives.clear();
  await unmountDatabase();
});

const relation: FieldAttributes = {
  id: 'tasks',
  type: 'relation',
  name: 'Tasks',
  index: 'a0',
  databaseId: 'taskDb',
};
const total: FieldAttributes = {
  id: 'total',
  type: 'rollup',
  name: 'Total',
  index: 'a1',
  relationFieldId: 'tasks',
  targetFieldId: 'hours',
  aggregation: 'sum',
};
const taskDb = {
  id: 'taskDb',
  type: 'database',
  parentId: 'space',
  name: 'Task list',
  fields: {
    hours: { id: 'hours', type: 'number', name: 'Hours', index: 'a0' },
    note: { id: 'note', type: 'text', name: 'Remarks', index: 'a1' },
  },
};

const show = (
  answer: () => object,
  options: Partial<Parameters<typeof mountDatabase>[0]> = {}
) => {
  const query = vi.fn((input: { type: string }) =>
    input.type === 'record.rollup.list' ? answer() : undefined
  );
  return mountDatabase({
    fields: [relation, total],
    records: [testRecord('a', 'Shot 1'), testRecord('b', 'Shot 2')],
    others: [taskDb],
    query,
    ...options,
  }).then((mounted) => ({ ...mounted, query }));
};
const ready = (value: number | null) => ({ value, isCalculating: false });
const cell = (id: string) =>
  [...document.querySelectorAll(`[data-field="${id}"]`)].map(
    (element) => element.textContent
  );

it('shows results, and new ones after a related row changes', async () => {
  let hours = 12.5;
  const { query, publish } = await show(() => ({
    values: { a: { total: ready(hours) }, b: { total: ready(null) } },
    unavailable: [],
  }));
  await waitFor(() => expect(cell('total')).toEqual(['12.5', '']));
  // One question for all rows of the page.
  const asked = () =>
    query.mock.calls.filter(([{ type }]) => type === 'record.rollup.list');
  expect(asked().at(-1)![0]).toMatchObject({ recordIds: ['a', 'b'] });

  hours = 20;
  const before = asked().length;
  act(() => {
    for (let row = 0; row < 50; row++)
      publish('node.updated', {
        id: `task-${row}`,
        type: 'record',
        databaseId: 'taskDb',
      });
  });
  await waitFor(() => expect(cell('total')).toEqual(['20', '']));
  // An import does not cause one read for each of its rows.
  expect(asked().length - before).toBeLessThan(5);
});

it('says that a result is not available, and not that it is zero', async () => {
  await show(() => ({ values: { a: {}, b: {} }, unavailable: ['total'] }));
  await waitFor(() =>
    expect(cell('total')).toEqual(['Not available', 'Not available'])
  );
});

it('sorts by a result in the local database, which has every row', async () => {
  const { query } = await show(() => ({ values: {}, unavailable: [] }), {
    views: [
      testView({
        sorts: { s: { id: 's', fieldId: 'total', direction: 'desc' } },
      }),
    ],
  });
  await waitFor(() =>
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'record.ranked.list' })
    )
  );
});

it('sets up a column that has no settings yet, as old versions made them', async () => {
  const { nodes } = await show(() => ({ values: {}, unavailable: [] }), {
    fields: [
      relation,
      { id: 'total', type: 'rollup', name: 'Total', index: 'a1' },
    ],
  });
  await waitFor(() =>
    expect(cell('total')).toEqual(['Not set up', 'Not set up'])
  );

  fireEvent.click(screen.getByText('Total'));
  fireEvent.click(await screen.findByText('Rollup settings'));
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Relation'), {
    target: { value: 'tasks' },
  });
  fireEvent.change(screen.getByLabelText('Calculation'), {
    target: { value: 'max' },
  });
  expect(save).toBeDisabled();
  const target = await screen.findByLabelText('Number field');
  expect(target).not.toHaveTextContent('Remarks');
  fireEvent.change(target, { target: { value: 'hours' } });
  fireEvent.click(save);
  expect(nodes.get('db')).toMatchObject({
    fields: {
      total: {
        relationFieldId: 'tasks',
        aggregation: 'max',
        targetFieldId: 'hours',
      },
    },
  });
});

it('marks an old result, and shows no zero for one that never was', async () => {
  await show(() => ({
    values: {
      a: { total: { value: 12, isCalculating: true } },
      b: { total: { value: null, isCalculating: true } },
    },
    unavailable: [],
  }));
  await waitFor(() =>
    expect(cell('total')).toEqual(['12Calculating', 'Calculating'])
  );
});

it('warns while results decide the order and are not all there', async () => {
  let isPending = true;
  const { publish } = await mountDatabase({
    fields: [relation, total],
    records: [testRecord('a', 'Shot 1')],
    others: [taskDb],
    views: [
      testView({
        sorts: { s: { id: 's', fieldId: 'total', direction: 'desc' } },
      }),
    ],
    query: ({ type }) =>
      type === 'record.rollup.pending'
        ? isPending
        : type === 'record.rollup.list'
          ? { values: {}, unavailable: [] }
          : undefined,
  });
  const notice = /still being calculated/;
  expect(await screen.findByText(notice)).toBeVisible();
  isPending = false;
  act(() => publish('record.results.updated', {}));
  await waitFor(() => expect(screen.queryByText(notice)).toBeNull());
});

it('lets a reader see the settings without changing them', async () => {
  await show(() => ({ values: {}, unavailable: [] }), { role: 'viewer' });
  fireEvent.click(await screen.findByText('Total'));
  fireEvent.click(await screen.findByText('Rollup settings'));
  const dialog = await screen.findByRole('dialog');
  for (const text of ['Tasks', 'Sum', 'Hours'])
    expect(dialog).toHaveTextContent(text);
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});

it.each(['viewer', 'editor'] as const)(
  'tells a %s that the rows it reads are archived',
  async (role) => {
    archives.set('taskDb', { rootId: 'space', at: '2026-12-01', by: 'user' });
    await show(
      () => ({ values: { a: { total: ready(3) } }, unavailable: [] }),
      { role }
    );
    await waitFor(() => expect(cell('total')).toContain('3'));
    fireEvent.click(screen.getByText('Total'));
    fireEvent.click(await screen.findByText('Rollup settings'));
    expect(await screen.findByText('Tasks (archived)')).toBeInTheDocument();
  }
);

it('keeps every key, the marks and the order in a view sorted by a result', async () => {
  const note: FieldAttributes = {
    id: 'note',
    type: 'text',
    name: 'Note',
    index: 'a2',
  };
  const records = [testRecord('a', 'Shot 1'), testRecord('b', 'Shot 2')];
  let saved = new Map<string, object>(records.map((row) => [row.id, row]));
  let order = ['a', 'b'];
  let isCalculating = false;
  const mounted = await mountDatabase({
    fields: [relation, total, note],
    records,
    others: [taskDb],
    unread: true,
    views: [
      testView({
        sorts: { s: { id: 's', fieldId: 'total', direction: 'asc' } },
      }),
    ],
    query: ({ type }) => {
      if (type === 'record.ranked.list')
        return order.map((id) => saved.get(id));
      if (type === 'record.rollup.pending') return isCalculating;
      if (type === 'record.rollup.list')
        return {
          values: {
            a: { total: { value: 1, isCalculating } },
            b: { total: { value: 2, isCalculating: false } },
          },
          unavailable: [],
        };
    },
  });
  saved = mounted.saved;
  const names = () =>
    [...document.querySelectorAll('.database-table-name-label')].map(
      (label) => label.textContent
    );
  await waitFor(() => expect(names()).toEqual(['Shot 1', 'Shot 2']));
  await waitFor(() => expect(cell('total')).toEqual(['1', '2']));

  const box = screen
    .getByText('Shot 1')
    .closest('.database-table-row')!
    .querySelector<HTMLTextAreaElement>(
      '[data-column="note"] :is(input, textarea)'
    )!;
  box.focus();
  const task = { id: 'task', type: 'record', databaseId: 'taskDb' };
  for (const [index, key] of [...'ABCDEFGH'].entries()) {
    fireEvent.change(box, { target: { value: box.value + key } });
    await act(() => new Promise((resolve) => setTimeout(resolve, 60)));
    if (index === 1) {
      isCalculating = true;
      act(() => mounted.publish('node.updated', task));
    }
    if (index === 4) {
      expect(cell('total')[0]).toContain('Calculating');
      expect(cell('total')[1]).toBe('2');
      isCalculating = false;
      order = ['b', 'a'];
      act(() => mounted.publish('node.updated', task));
    }
  }
  expect(names()).toEqual(['Shot 2', 'Shot 1']);
  expect(cell('total')).toEqual(['2', '1']);
  expect(box).toHaveFocus();
  await waitFor(() =>
    expect(saved.get('a')).toMatchObject({
      fields: { note: { value: 'ABCDEFGH' } },
    })
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
  expect(box.value).toBe('ABCDEFGH');
});

const formula = (
  id: string,
  resultType: string,
  expression = '[total] + 1'
): FieldAttributes => ({
  id,
  type: 'rollup',
  name: `Result ${id}`,
  index: `b${id}`,
  expression,
  resultType,
});

it('shows the results of formulas by their type, and errors as errors', async () => {
  const value = (value: unknown, isCalculating = false) => ({
    value,
    isCalculating,
  });
  await show(
    () => ({
      values: {
        a: {
          text: value('3 left'),
          date: value('2026-03-01'),
          boolean: value(true),
        },
        b: {
          text: value({ error: 'zero' }),
          date: value('2026-03-01', true),
          boolean: value(null),
        },
      },
      unavailable: ['number'],
    }),
    {
      fields: ['text', 'date', 'boolean', 'number'].map((type) =>
        formula(type, type)
      ),
    }
  );
  // The day that was saved, in any time zone.
  const day = new Date(2026, 2, 1).toLocaleDateString();
  await waitFor(() =>
    expect(cell('text')).toEqual(['3 left', 'Error: Division by zero'])
  );
  expect(cell('date')).toEqual([day, `${day}Calculating`]);
  expect(cell('number')).toEqual(['Not available', 'Not available']);
  const boxes = [...document.querySelectorAll('[data-field="boolean"] button')];
  expect(boxes.map((box) => box.getAttribute('aria-checked'))).toEqual([
    'true',
    'false',
  ]);
  for (const box of boxes) expect(box).toBeDisabled();
});

it('writes a formula with the names of the fields, and saves their ids', async () => {
  const { nodes } = await show(() => ({ values: {}, unavailable: [] }), {
    fields: [relation, total, formula('f', 'number')],
  });
  fireEvent.click(await screen.findByText('Result f'));
  fireEvent.click(await screen.findByText('Formula'));
  const box = screen.getByRole('textbox', {
    name: 'Formula',
  }) as HTMLTextAreaElement;
  expect(box.value).toBe('[Total] + 1');
  // What the filters of the views compare with stays as it is.
  expect(screen.getByLabelText('Result')).toBeDisabled();
  const save = screen.getByRole('button', { name: 'Save' });

  for (const [text, message] of [
    ['[Total] +', 'The formula cannot be read'],
    ['[Tasks]', 'A field is missing or cannot be used: Tasks'],
    ['SUM([Total])', 'Unknown function: SUM'],
    ['[Result f]', 'The formula depends on itself'],
  ] as const) {
    fireEvent.change(box, { target: { value: text } });
    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(save).toBeDisabled();
  }

  // From the lists, to where the cursor is.
  fireEvent.change(box, { target: { value: ' * 2' } });
  box.setSelectionRange(0, 0);
  const fields = screen.getByLabelText('Insert a field');
  expect(fields).not.toHaveTextContent('Tasks');
  fireEvent.change(fields, { target: { value: 'Total' } });
  expect(box.value).toBe('[Total] * 2');
  fireEvent.click(save);
  expect(nodes.get('db')).toMatchObject({
    fields: { f: { expression: '[total] * 2', resultType: 'number' } },
  });
});

it('lets a reader read the formula', async () => {
  await show(() => ({ values: {}, unavailable: [] }), {
    fields: [relation, total, formula('f', 'number')],
    role: 'viewer',
  });
  fireEvent.click(await screen.findByText('Result f'));
  fireEvent.click(await screen.findByText('Formula'));
  expect(await screen.findByRole('dialog')).toHaveTextContent('[Total] + 1');
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
});
