import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  mountDatabase,
  testRecord,
  testView,
  unmountDatabase,
} from '../helpers/database';

// What this device keeps. It outlives the page, like the real one.
const device = vi.hoisted(() => ({
  values: new Map<string, unknown>(),
  listeners: new Set<() => void>(),
}));
vi.mock('@colanode/ui/hooks/use-metadata', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useMetadata: (namespace: string, key: string) => {
      const id = `${namespace}.${key}`;
      const value = useSyncExternalStore(
        (listener) => {
          device.listeners.add(listener);
          return () => device.listeners.delete(listener);
        },
        () => device.values.get(id)
      );
      return [
        value,
        (next: unknown) => {
          if (next === undefined) device.values.delete(id);
          else device.values.set(id, JSON.parse(JSON.stringify(next)));
          device.listeners.forEach((listener) => listener());
        },
      ];
    },
  };
});
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

beforeEach(() => device.values.clear());
afterEach(unmountDatabase);

const nameFilter = (value: string) => ({
  name: {
    id: 'name',
    fieldId: 'name',
    type: 'field',
    operator: 'contains',
    value,
  },
});
const noteFilter = (value: string) => ({
  note: {
    id: 'note',
    fieldId: 'note',
    type: 'field',
    operator: 'contains',
    value,
  },
});
const text = (value: string) => ({ note: { type: 'text' as const, value } });

const show = (options: Partial<Parameters<typeof mountDatabase>[0]> = {}) =>
  mountDatabase({
    fields: [{ id: 'note', type: 'text', name: 'Note', index: 'a0' }],
    records: [
      testRecord('a', 'Apple', text('red')),
      testRecord('b', 'Banana', text('yellow')),
      testRecord('c', 'Cherry', text('red')),
    ],
    ...options,
  });

const rows = () =>
  screen
    .queryAllByRole('checkbox', { name: /^Select (?!loaded rows)/ })
    .map((box) => box.getAttribute('aria-label')!.replace('Select ', ''));
const marker = () =>
  screen.queryByRole('group', { name: 'Your own filters and sorts' });
const writes = (mutate: { mock: { calls: { type: string }[][] } }) =>
  mutate.mock.calls.map(([input]) => input!.type);

const nameHeader = () =>
  waitFor(() => {
    const header = document.querySelector('.database-table-name-rule');
    if (!header) throw new Error('No name column');
    return header;
  });
const filterByName = async (value: string) => {
  fireEvent.click(await nameHeader());
  fireEvent.click(await screen.findByText('Filter'));
  const input = await waitFor(() => {
    const field = [...document.querySelectorAll('input')].find((element) =>
      element.closest('[data-slot=popover-content]')
    );
    if (!field || screen.queryByText('Sort ascending')) throw new Error();
    return field;
  });
  // Which rows match is easier to follow with "contains" than with "is equal".
  const operator = input
    .closest('[data-slot=popover-content]')!
    .querySelector('[aria-haspopup=menu]')!;
  if (!/^contains$/i.test(operator.textContent!)) {
    fireEvent.keyDown(operator, { key: 'Enter' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /^contains$/i })
    );
  }
  fireEvent.change(input, { target: { value } });
};
const sortByName = async (order: 'ascending' | 'descending') => {
  fireEvent.click(await nameHeader());
  fireEvent.click(await screen.findByText(`Sort ${order}`));
};

it('filters for me alone until I apply it to the shared view', async () => {
  const { nodes, mutate } = await show();
  await filterByName('an');
  await waitFor(() => expect(rows()).toEqual(['Banana']));
  expect(marker()).toHaveTextContent('Others do not see this');
  expect(nodes.get('view')).not.toHaveProperty('filters');
  expect(writes(mutate)).toEqual([]);

  fireEvent.click(screen.getByRole('button', { name: 'Apply to shared view' }));
  await waitFor(() => expect(marker()).toBeNull());
  expect(writes(mutate)).toEqual(['node.update']);
  expect(nodes.get('view')).toMatchObject({ filters: nameFilter('an') });
  expect(device.values.size).toBe(0);
  expect(rows()).toEqual(['Banana']);
});

it('is still there after a reload, and can be dropped', async () => {
  const views = [testView({ filters: noteFilter('red') })];
  await show({ views });
  await sortByName('descending');
  await waitFor(() => expect(rows()).toEqual(['Cherry', 'Apple']));

  await unmountDatabase();
  const { mutate } = await show({ views });
  await waitFor(() => expect(rows()).toEqual(['Cherry', 'Apple']));
  fireEvent.click(screen.getByRole('button', { name: 'Drop my changes' }));
  await waitFor(() => expect(marker()).toBeNull());
  expect(writes(mutate)).toEqual([]);
  expect(device.values.size).toBe(0);
});

it.each([
  { who: 'a viewer', role: 'viewer' as const, locked: false },
  {
    who: 'an editor of a locked database',
    role: 'admin' as const,
    locked: true,
  },
])('lets $who filter and sort without offering to share it', async (each) => {
  const { mutate } = await show(each);
  await filterByName('a');
  await sortByName('descending');
  await waitFor(() => expect(rows()).toEqual(['Banana', 'Apple']));
  expect(marker()).toBeVisible();
  expect(
    screen.queryByRole('button', { name: 'Apply to shared view' })
  ).toBeNull();
  expect(!!screen.queryByText(/The database is locked, so/)).toBe(each.locked);
  expect(writes(mutate)).toEqual([]);
});

it('opens a filter that is already there from the column menu', async () => {
  await show({
    locked: true,
    views: [testView({ filters: nameFilter('an') })],
  });
  await waitFor(() => expect(rows()).toEqual(['Banana']));
  await filterByName('ch');
  await waitFor(() => expect(rows()).toEqual(['Cherry']));
});

it('takes in what others change and warns about the same setting', async () => {
  const { mutate, nodes } = await show();
  await filterByName('a');
  await waitFor(() => expect(rows()).toEqual(['Apple', 'Banana']));
  const others = (values: object) =>
    act(async () => {
      await mutate({
        type: 'node.update',
        nodeId: 'view',
        attributes: values,
      });
    });

  await others({ filters: noteFilter('red') });
  await waitFor(() => expect(rows()).toEqual(['Apple']));
  expect(screen.queryByText(/Someone has changed/)).toBeNull();

  await others({ filters: { ...noteFilter('red'), ...nameFilter('ch') } });
  await screen.findByText(/Someone has changed.*Applying yours replaces/);
  expect(rows()).toEqual(['Apple']);

  fireEvent.click(screen.getByRole('button', { name: 'Apply to shared view' }));
  await waitFor(() => expect(marker()).toBeNull());
  expect(nodes.get('view')).toMatchObject({
    filters: { ...noteFilter('red'), ...nameFilter('a') },
  });
});

it('keeps my changes when the shared view could not be saved', async () => {
  const failed = vi.spyOn(toast, 'error').mockReturnValue('');
  const { mutate, nodes } = await show();
  await filterByName('an');
  await waitFor(() => expect(rows()).toEqual(['Banana']));
  mutate.mockResolvedValueOnce({ success: false } as never);
  fireEvent.click(screen.getByRole('button', { name: 'Apply to shared view' }));
  await waitFor(() => expect(failed).toHaveBeenCalledOnce());
  await screen.findByRole('button', { name: 'Apply to shared view' });
  expect(rows()).toEqual(['Banana']);
  expect(nodes.get('view')).not.toHaveProperty('filters');
  expect(device.values.size).toBe(1);
});

it('keeps a row I add in sight, also while I share the filter', async () => {
  const { mutate } = await show();
  await filterByName('an');
  await waitFor(() => expect(rows()).toEqual(['Banana']));
  fireEvent.click(screen.getByText('Add record'));
  // It has no name yet, so it does not match the filter.
  await waitFor(() => expect(rows()).toEqual(['Banana', 'row 2']));
  fireEvent.click(screen.getByRole('button', { name: 'Apply to shared view' }));
  await waitFor(() => expect(marker()).toBeNull());
  expect(writes(mutate)).toContain('node.create');
  expect(rows()).toEqual(['Banana', 'row 2']);
});

it('sets the saved order aside for me alone, and offers no row moves', async () => {
  const { nodes, mutate } = await show({
    views: [testView({ manualSort: true, manualRowOrder: ['b', 'c', 'a'] })],
  });
  await waitFor(() => expect(rows()).toEqual(['Banana', 'Cherry', 'Apple']));
  expect(screen.getByRole('button', { name: 'Reorder Apple' })).toBeVisible();
  await filterByName('a');
  await waitFor(() => expect(rows()).toEqual(['Banana', 'Apple']));
  expect(screen.queryByRole('button', { name: 'Reorder Apple' })).toBeNull();
  await sortByName('ascending');
  await waitFor(() => expect(rows()).toEqual(['Apple', 'Banana']));
  expect(nodes.get('view')).toMatchObject({ manualSort: true });
  expect(writes(mutate)).toEqual([]);
});
