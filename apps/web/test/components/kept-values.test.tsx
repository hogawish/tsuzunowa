import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import type { KeptValue } from '@colanode/client/types';
import type { FieldAttributes, NodeRole } from '@colanode/core';
import { RecordAttributes } from '@colanode/ui/components/records/record-attributes';
import { RecordProvider } from '@colanode/ui/components/records/record-provider';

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

afterEach(unmountDatabase);

const note: FieldAttributes = {
  id: 'note',
  type: 'text',
  name: 'Note',
  index: 'a0',
};
const count: FieldAttributes = {
  id: 'count',
  type: 'number',
  name: 'Count',
  index: 'a1',
};
const due: FieldAttributes = {
  id: 'due',
  type: 'number',
  name: 'Due',
  index: 'a2',
  previous: [{ id: 'due-text', type: 'text' }],
};
const row = testRecord('row', 'Their name', {
  note: { type: 'text', value: 'Their note' },
  count: { type: 'number', value: 120 },
});
const keep = (place: string, mine: KeptValue['mine']): KeptValue => ({
  nodeId: 'row',
  place,
  base: null,
  mine,
  createdAt: '2026-12-01T00:00:00.000Z',
});

const show = async (
  kept: KeptValue[],
  {
    role = 'admin',
    page = false,
    record = row,
  }: { role?: NodeRole; page?: boolean; record?: typeof row } = {}
) => {
  const mounted = await mountDatabase({
    fields: [note, count, due],
    views: [testView()],
    records: [record],
    role,
    query: ({ type }) => (type === 'kept.values.list' ? kept : undefined),
    ...(page && {
      children: (
        <RecordProvider record={record as never} role={role}>
          <RecordAttributes />
        </RecordProvider>
      ),
    }),
  });
  return mounted;
};
const marks = () => screen.queryAllByRole('button', { name: /another value/ });
const open = async (name: RegExp) => {
  await userEvent.click(await screen.findByRole('button', { name }));
  return within(await screen.findByRole('dialog', { name: 'Choose a value' }));
};

it('marks only the values that are not what the person entered', async () => {
  await show([
    keep('name', 'My name'),
    keep('note', { type: 'text', value: 'Their note' }),
    keep('count', { type: 'number', value: 100 }),
    { ...keep('note', null), nodeId: 'another row' },
  ]);
  await waitFor(() => expect(marks()).toHaveLength(2));
  expect(marks().map((mark) => mark.getAttribute('aria-label'))).toEqual([
    'You entered another value for the title',
    'You entered another value for Count',
  ]);
});

it('enters the own value as an ordinary edit', async () => {
  const { mutate } = await show([
    keep('count', { type: 'number', value: 100 }),
  ]);
  const dialog = await open(/for Count/);
  expect(
    dialog.getAllByRole('button').map((button) => button.textContent)
  ).toEqual(['Your value100', 'Current value120']);
  await userEvent.click(dialog.getByRole('button', { name: /Your value/ }));
  await waitFor(() => expect(mutate).toHaveBeenCalledOnce());
  expect(mutate.mock.calls[0]![0]).toMatchObject({
    type: 'node.update',
    nodeId: 'row',
    attributes: { fields: { count: { type: 'number', value: 100 } } },
  });
  // It is what the cell holds now.
  await waitFor(() => expect(marks()).toEqual([]));
});

it('empties a cell when that is what the person did', async () => {
  const { mutate } = await show([keep('note', null)]);
  const dialog = await open(/for Note/);
  await userEvent.click(dialog.getByRole('button', { name: /Your value/ }));
  await waitFor(() => expect(mutate).toHaveBeenCalledOnce());
  const { attributes } = mutate.mock.calls[0]![0] as {
    attributes?: { fields: object };
  };
  expect(Object.keys(attributes!.fields)).toEqual(['count']);
});

it('only forgets the own value when the current one is chosen', async () => {
  const { mutate } = await show([keep('name', 'My name')]);
  const dialog = await open(/for the title/);
  await userEvent.click(dialog.getByRole('button', { name: /Current value/ }));
  expect(mutate.mock.calls.map(([input]) => input)).toEqual([
    {
      type: 'kept.value.forget',
      userId: 'user',
      nodeId: 'row',
      place: 'name',
      createdAt: '2026-12-01T00:00:00.000Z',
    },
  ]);
});

it('lets someone who can no longer edit read and copy it', async () => {
  const { mutate } = await show(
    [keep('note', { type: 'text', value: 'My long note' })],
    { role: 'viewer', page: true, record: { ...row, createdBy: 'other' } }
  );
  const dialog = await open(/for Note/);
  expect(dialog.queryByRole('button', { name: /Your value/ })).toBeNull();
  // Brings a clipboard along.
  const user = userEvent.setup();
  await user.click(dialog.getByRole('button', { name: 'Copy' }));
  expect(await navigator.clipboard.readText()).toBe('My long note');
  expect(mutate).not.toHaveBeenCalled();
});

it('cannot enter a value from before the type of the column changed', async () => {
  await show([keep('due-text', { type: 'text', value: 'in May' })], {
    page: true,
  });
  const dialog = await open(/for Due/);
  expect(dialog.getByText('in May')).toBeVisible();
  expect(dialog.queryByRole('button', { name: /Your value/ })).toBeNull();
  await act(async () => {});
});
