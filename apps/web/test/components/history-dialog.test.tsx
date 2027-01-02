import { eq, useLiveQuery } from '@tanstack/react-db';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { LocalPageNode, LocalRecordNode } from '@colanode/client/types';
import type { FieldAttributes, HistoryEntry } from '@colanode/core';
import { HistoryDialog } from '@colanode/ui/components/nodes/history-dialog';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

import {
  mountDatabase,
  testRecord,
  unmountDatabase,
} from '../helpers/database';

afterEach(unmountDatabase);

const status = {
  id: 'status',
  type: 'select',
  name: 'Status',
  index: 'a0',
  options: {
    open: { id: 'open', name: 'In review', color: 'blue', index: 'a0' },
    done: { id: 'done', name: 'Approved', color: 'green', index: 'a1' },
  },
} as FieldAttributes;
// It was a text column before, and "about 90" is not a number.
const price = {
  id: 'price',
  type: 'number',
  name: 'Price',
  index: 'a1',
  previous: [{ id: 'priceText', type: 'text' }],
} as FieldAttributes;
const artist = {
  id: 'artist',
  type: 'collaborator',
  name: 'Artist',
  index: 'a2',
} as FieldAttributes;

const at = '2026-12-30T05:00:00.000Z';
const option = (value: string) => ({ type: 'string' as const, value });
const entries: HistoryEntry[] = [
  {
    id: '5',
    at,
    userIds: ['user', 'other'],
    kind: 'body',
    range: { from: '7', to: '9' },
    changes: 2,
  },
  {
    id: '4',
    at,
    userIds: ['other'],
    kind: 'field',
    fieldId: 'status',
    before: { status: option('open') },
    after: { status: option('done') },
  },
  {
    id: '3',
    at,
    userIds: ['user'],
    kind: 'field',
    fieldId: 'price',
    before: { priceText: { type: 'text', value: 'about 90' } },
    after: { price: { type: 'number', value: 90 } },
  },
  {
    id: '2',
    at,
    userIds: ['user'],
    kind: 'name',
    before: 'cut_010',
    after: 'cut_010_v2',
  },
  {
    id: '1',
    at,
    userIds: ['gone'],
    kind: 'field',
    fieldId: 'status',
    before: {},
    after: { status: option('open') },
  },
];

const Shown = ({ id }: { id: string }) => {
  const { collections } = useWorkspace();
  const [node] = useLiveQuery((q) =>
    q.from({ nodes: collections.nodes }).where(({ nodes }) => eq(nodes.id, id))
  ).data;
  return node ? (
    <HistoryDialog
      node={node as LocalPageNode | LocalRecordNode}
      role="editor"
    />
  ) : null;
};

const open = async (
  answer: (input: { type: string; before?: string }) => unknown,
  { id = 'r1', others = [] as object[] } = {}
) => {
  const query = vi.fn((input: { type: string }) =>
    input.type.startsWith('change.history') ? answer(input) : undefined
  );
  const database = await mountDatabase({
    children: <Shown id={id} />,
    fields: [status, price, artist],
    records: [
      testRecord('r1', 'cut_010_v2', {
        status: option('done'),
        price: { type: 'number', value: 90 },
      }),
    ],
    others,
    query,
  });
  fireEvent.click(await screen.findByRole('button', { name: 'History' }));
  return { ...database, query };
};
const page = (list = entries, nextCursor: string | null = null) => ({
  entries: list,
  nextCursor,
});
const rows = async () => {
  await screen.findAllByRole('listitem');
  return screen.getAllByRole('listitem');
};
const restoreIn = (row: HTMLElement) =>
  within(row).getByRole('button', { name: 'Restore' });

it('shows values, title and body in one list, the way the cells do', async () => {
  await open(() => page());
  const [body, select, number, name, first] = await rows();
  await waitFor(() => expect(body).toHaveTextContent('Alice, Bob'));
  expect(body).toHaveTextContent('Body2 changes');
  expect(select).toHaveTextContent('StatusIn reviewApproved');
  expect(within(select!).getByText('Approved')).toHaveClass('rounded-md');
  expect(number).toHaveTextContent('Priceabout 90');
  expect(
    within(number!).getByRole('img', { name: /Not converted to/ })
  ).toBeInTheDocument();
  expect(name).toHaveTextContent('Namecut_010cut_010_v2');
  expect(first).toHaveTextContent('Unknown');
  expect(first).toHaveTextContent('Status(empty)In review');
  for (const label of ['From', 'To', 'Compare', 'Load versions'])
    expect(screen.queryByText(label)).toBeNull();
});

it('names everybody a change was about', async () => {
  await open(() =>
    page([
      {
        id: '1',
        at,
        userIds: ['gone'],
        kind: 'field',
        fieldId: 'artist',
        before: { artist: { type: 'string_array', value: ['user', 'other'] } },
        after: { artist: { type: 'string_array', value: ['other'] } },
      },
    ])
  );
  const [row] = await rows();
  await waitFor(() => expect(row).toHaveTextContent(/Alice.*Bob.*Bob/));
  expect(row).not.toHaveTextContent('+1');
});

it('restores only the value or title that was chosen', async () => {
  const { mutate } = await open(() => page());
  const [, select, number, name] = await rows();
  const saved = async (row: HTMLElement) => {
    mutate.mockClear();
    fireEvent.click(restoreIn(row));
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
    return mutate.mock.calls[0]![0];
  };
  expect(await saved(select!)).toMatchObject({
    type: 'node.update',
    nodeId: 'r1',
    attributes: {
      name: 'cut_010_v2',
      fields: {
        status: option('open'),
        price: { type: 'number', value: 90 },
      },
    },
  });
  // What the type cannot hold goes back as the original.
  expect(await saved(number!)).toMatchObject({
    attributes: {
      fields: {
        status: option('open'),
        priceText: { type: 'text', value: 'about 90' },
      },
    },
  });
  expect(mutate.mock.calls[0]![0].attributes).not.toHaveProperty(
    'fields.price'
  );
  expect(await saved(name!)).toMatchObject({
    attributes: { name: 'cut_010' },
  });
  // It is there again, so there is nothing left to restore.
  await waitFor(() => expect(restoreIn(name!)).toBeDisabled());
});

it('opens what changed in the body and restores that part', async () => {
  const { mutate, query } = await open(({ type }) =>
    type === 'change.history.body'
      ? {
          changes: [
            {
              id: 'b',
              kind: 'changed',
              before: { type: 'paragraph', text: 'clear sky' },
              after: { type: 'paragraph', text: 'rain' },
            },
          ],
        }
      : page()
  );
  const [body] = await rows();
  fireEvent.click(within(body!).getByRole('button', { name: '2 changes' }));
  expect(await screen.findByText('clear sky')).toBeInTheDocument();
  expect(screen.getByText('rain')).toBeInTheDocument();
  const lists = () =>
    query.mock.calls.filter(([{ type }]) => type === 'change.history').length;
  const before = lists();
  fireEvent.click(restoreIn(body!));
  await waitFor(() =>
    expect(mutate).toHaveBeenCalledWith({
      type: 'document.restore',
      userId: 'user',
      nodeId: 'r1',
      range: { from: '7', to: '9' },
    })
  );
  await waitFor(() => expect(lists()).toBe(before + 1));
});

it('goes on with older changes, and starts over after an edit', async () => {
  let list = entries.slice(0, 3);
  const { arrive } = await open(({ before }) =>
    before === '3' ? page(entries.slice(3)) : page(list, '3')
  );
  expect(await rows()).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Show older changes' }));
  await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(5));
  expect(screen.queryByText('Show older changes')).toBeNull();

  list = [{ ...entries[3]!, id: '6' }, ...list];
  arrive('r1', { serverRevision: '12' });
  await waitFor(() =>
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Namecut_010')
  );
});

it('restores nothing in a locked page', async () => {
  await open(() => page(entries.filter(({ kind }) => kind !== 'field')), {
    id: 'page',
    others: [
      {
        id: 'page',
        type: 'page',
        parentId: 'space',
        name: 'cut_010_v2',
        locked: true,
      },
    ],
  });
  const [, name] = await rows();
  expect(name).toHaveTextContent('Title');
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
});

it('restores no title, value or body in a locked row', async () => {
  const { arrive } = await open(() => page());
  expect(await rows()).toHaveLength(5);
  expect(screen.getAllByRole('button', { name: 'Restore' })).toHaveLength(5);
  arrive('r1', { locked: true });
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()
  );
  expect(screen.getAllByRole('listitem')).toHaveLength(5);
});

it('says when the history cannot be read, or has nothing in it', async () => {
  await open(() => null);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'History is unavailable'
  );
  await unmountDatabase();
  await open(() => page([]));
  expect(
    await screen.findByText('Nothing was changed in the last 30 days.')
  ).toBeInTheDocument();
});

it('shows what was not kept and puts it back', async () => {
  const lost: HistoryEntry[] = [
    {
      id: '4',
      at,
      userIds: ['other'],
      kind: 'lost-body',
      range: { lostFrom: 'u1', lostTo: 'u2' },
      changes: 1,
    },
    {
      id: '3',
      at,
      userIds: ['other'],
      kind: 'lost-field',
      fieldId: 'status',
      before: null,
      after: { status: option('open') },
    },
    {
      id: '2',
      at,
      userIds: ['user'],
      kind: 'lost-name',
      before: 'cut_010',
      after: 'cut_010_b',
    },
    { id: '1', at, userIds: ['user'], kind: 'lost-text', text: 'somewhere' },
  ];
  const database = await open(({ type }) =>
    type === 'change.history'
      ? page(lost)
      : {
          changes: [
            {
              id: 'a',
              kind: 'added',
              before: null,
              after: { type: 'paragraph', text: 'typed at once' },
            },
          ],
        }
  );
  const [body, value, name, text] = await rows();
  for (const row of [body, value, name, text])
    expect(row).toHaveTextContent('not kept');

  fireEvent.click(within(body!).getByRole('button', { name: '1 change' }));
  expect(await within(body!).findByText('typed at once')).toBeVisible();
  expect(database.query).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'change.history.body',
      range: { lostFrom: 'u1', lostTo: 'u2' },
    })
  );

  // What there was before is not known any more.
  expect(value).toHaveTextContent('In review');
  expect(within(value!).queryByRole('img', { name: 'changed to' })).toBeNull();
  expect(name).toHaveTextContent('cut_010_b');
  expect(text).toHaveTextContent('somewhere');
  expect(within(text!).queryByRole('button')).toBeNull();

  fireEvent.click(restoreIn(value!));
  fireEvent.click(restoreIn(name!));
  await waitFor(() => {
    expect(restoreIn(value!)).toBeDisabled();
    expect(restoreIn(name!)).toBeDisabled();
  });
});
