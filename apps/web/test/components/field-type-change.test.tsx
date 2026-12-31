import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type {
  FieldAttributes,
  FieldChangePreview,
  FieldChangeStatus,
} from '@colanode/core';

import {
  mountDatabase,
  testRecord,
  unmountDatabase,
} from '../helpers/database';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

beforeEach(() => {
  // The list of types scrolls to its active item, which jsdom cannot do.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await unmountDatabase();
});

const price: FieldAttributes = {
  id: 'price',
  type: 'text',
  name: 'Price',
  index: 'a0',
};
const changed: FieldAttributes = {
  ...price,
  id: 'amount',
  type: 'number',
  previous: [{ id: 'price', type: 'text' }],
};
const text = (value: string) => ({ type: 'text' as const, value });
const preview: FieldChangePreview = {
  total: 1203,
  empty: 1,
  converted: 1200,
  unconverted: 2,
  samples: [
    { name: 'Shot 1', text: '1,234' },
    { name: 'Shot 2', text: 'about 5' },
  ],
  options: { added: 0, total: 0, max: 500 },
  views: [{ id: 'view', name: 'Cheap', lost: ['filter'] }],
  rollups: ['Total'],
  formulas: [
    { name: 'Tax', errors: 2, changed: 1, stops: false },
    { name: 'Label', errors: 0, changed: 0, stops: false },
    { name: 'Share', errors: 0, changed: 0, stops: true },
  ],
  notionSync: true,
};
const idle: FieldChangeStatus = {
  phase: 'none',
  processed: 0,
  total: 0,
  unconverted: 0,
};

/** Answers the calls about a change of type; the rest goes on as before. */
const answer = (replies: {
  preview?: FieldChangePreview;
  status?: FieldChangeStatus[];
}) => {
  const others = window.colanode.executeMutation;
  const calls: Record<string, unknown>[] = [];
  const status = [...(replies.status ?? [idle])];
  window.colanode.executeMutation = (async (input: {
    type: string;
    action: string;
  }) => {
    if (input.type !== 'field.change') return others(input as never);
    calls.push(input);
    const { action } = input;
    if (action === 'preview')
      return {
        success: true,
        output: { action, preview: replies.preview ?? preview },
      };
    const next = status.length > 1 ? status.shift()! : status[0]!;
    return {
      success: true,
      output: { action, status: next },
    };
  }) as never;
  return calls;
};

const open = async (options: Parameters<typeof mountDatabase>[0]) => {
  const mounted = await mountDatabase(options);
  fireEvent.click(await screen.findByText('Price'));
  return mounted;
};
const choose = async (name: string) => {
  fireEvent.click(await screen.findByText('Change type'));
  const dialog = await screen.findByRole('alertdialog');
  fireEvent.click(await within(dialog).findByRole('combobox'));
  fireEvent.click(await screen.findByRole('option', { name }));
  return dialog;
};

it('says what will happen before anything does', async () => {
  await open({ fields: [price], records: [testRecord('a', 'Shot 1')] });
  const calls = answer({});
  const dialog = await choose('Number');
  await waitFor(() => expect(dialog).toHaveTextContent('1,200values can be'));
  expect(dialog).toHaveTextContent('2values cannot');
  expect(dialog).toHaveTextContent('1,234 · Shot 1');
  expect(dialog).toHaveTextContent('In the view “Cheap”, a filter stops');
  expect(dialog).toHaveTextContent('no longer add it up: Total');
  expect(dialog).toHaveTextContent(
    'The formula “Tax” will show an error in 2 rows and another result in 1 row.'
  );
  expect(dialog).toHaveTextContent('“Label” uses this column and keeps its');
  expect(dialog).toHaveTextContent('“Share” can no longer be calculated');
  expect(dialog).toHaveTextContent('sync with Notion stops');
  expect(calls.map(({ action }) => action)).toEqual(['status', 'preview']);
});

it('starts it, says how far it is, and what is left', async () => {
  const loading = vi.spyOn(toast, 'loading');
  const success = vi.spyOn(toast, 'success');
  const { arrive } = await open({
    fields: [price],
    records: [testRecord('a', 'Shot 1')],
  });
  const running = {
    ...idle,
    phase: 'running' as const,
    type: 'number' as const,
  };
  const calls = answer({
    status: [
      idle,
      { ...running, total: 1203 },
      {
        ...running,
        phase: 'done',
        processed: 1203,
        total: 1203,
        unconverted: 2,
      },
    ],
  });
  const dialog = await choose('Number');
  const button = within(dialog).getByRole('button', { name: 'Change type' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() =>
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  );
  expect(calls.find(({ action }) => action === 'start')).toMatchObject({
    change: { databaseId: 'db', fieldId: 'price', type: 'number' },
  });
  expect(loading).toHaveBeenCalledWith(
    'Changing “Price” to Number…',
    expect.objectContaining({
      description: '0 of 1,203 rows. You can go on working.',
    })
  );
  // The server is done, but the rows are still on their way to this device.
  await waitFor(
    () =>
      expect(loading).toHaveBeenCalledWith(
        'Changing “Price” to Number…',
        expect.objectContaining({
          description: 'All rows are converted. This device is receiving them.',
        })
      ),
    { timeout: 3000 }
  );
  expect(success).not.toHaveBeenCalled();
  arrive('db', { fields: { amount: changed } });
  await waitFor(() => expect(success).toHaveBeenCalled(), { timeout: 3000 });
  expect(success.mock.calls[0]![1]!.description).toContain(
    '2 values could not be converted'
  );
});

it('does not start one that would make too many options', async () => {
  await open({ fields: [price], records: [testRecord('a', 'Shot 1')] });
  answer({
    preview: { ...preview, options: { added: 900, total: 900, max: 500 } },
  });
  const dialog = await choose('Select');
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'up to 500'
  );
  expect(
    within(dialog).getByRole('button', { name: 'Change type' })
  ).toBeDisabled();
});

it('shows a change that is already going on, and can stop it', async () => {
  await open({ fields: [price], records: [testRecord('a', 'Shot 1')] });
  const calls = answer({
    status: [
      {
        phase: 'running',
        fieldId: 'price',
        type: 'date',
        processed: 40,
        total: 90,
        unconverted: 0,
      },
      { ...idle, phase: 'cancelled' },
    ],
  });
  fireEvent.click(await screen.findByText('Change type'));
  const dialog = await screen.findByRole('alertdialog');
  await waitFor(() => expect(dialog).toHaveTextContent('40 of 90 rows'));
  fireEvent.click(within(dialog).getByText('Stop the change'));
  await waitFor(() =>
    expect(calls.map(({ action }) => action)).toContain('cancel')
  );
});

it('is not offered to people who cannot, or for other columns', async () => {
  await open({ fields: [price], locked: true });
  await screen.findByText('Sort ascending');
  expect(screen.queryByText('Change type')).not.toBeInTheDocument();
  await unmountDatabase();
  await open({
    fields: [{ ...price, type: 'collaborator' } as FieldAttributes],
  });
  await screen.findByText('Hide in view');
  expect(screen.queryByText('Change type')).not.toBeInTheDocument();
});

const originalCell = () =>
  document.querySelector<HTMLElement>('[data-original-value]');

it('shows what could not be converted until a new value is entered', async () => {
  const { saved } = await mountDatabase({
    fields: [changed],
    records: [testRecord('a', 'Shot 1', { price: text('1,234') })],
  });
  await waitFor(() => expect(originalCell()).toHaveTextContent('1,234'));
  const input = originalCell()!.parentElement!.querySelector('input')!;
  // Passing through the box is not emptying it.
  fireEvent.focus(input);
  fireEvent.blur(input);
  expect(originalCell()).toHaveTextContent('1,234');
  input.focus();
  fireEvent.change(input, { target: { value: '1234' } });
  fireEvent.blur(input);
  await waitFor(() => expect(originalCell()).not.toBeInTheDocument());
  await waitFor(() =>
    expect((saved.get('a') as { fields: object }).fields).toEqual({
      price: text('1,234'),
      amount: { type: 'number', value: 1234 },
    })
  );
});

it('stays empty once somebody empties it', async () => {
  const { saved } = await mountDatabase({
    fields: [changed],
    records: [
      testRecord('a', 'Shot 1', {
        price: text('1,234'),
        amount: { type: 'number', value: 5 },
      }),
      testRecord('b', 'Shot 2', { price: text('about 5') }),
    ],
  });
  const input = await screen.findByDisplayValue('5');
  input.focus();
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.blur(input);
  fireEvent.click(await screen.findByLabelText('Remove the original value'));
  await waitFor(() => {
    for (const id of ['a', 'b'])
      expect((saved.get(id) as { fields: object }).fields).toEqual({});
  });
  expect(originalCell()).not.toBeInTheDocument();
});
