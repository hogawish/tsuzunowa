import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DatabaseViewLayout, FieldAttributes } from '@colanode/core';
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
vi.mock('@colanode/ui/components/records/record-avatar', () => ({
  RecordAvatar: () => null,
}));

beforeEach(() => {
  // The list of types scrolls to its active item, which jsdom cannot do.
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(unmountDatabase);

const note: FieldAttributes = {
  id: 'note',
  type: 'text',
  name: 'Note',
  index: 'a0',
};
const record = testRecord('a', 'Shot 1');
type Options = Partial<Parameters<typeof mountDatabase>[0]>;

const openRecord = async (options: Options = {}) => {
  const mounted = await mountDatabase({
    fields: [note],
    records: [record],
    children: (
      <RecordProvider record={record as never} role={options.role ?? 'admin'}>
        <RecordAttributes />
      </RecordProvider>
    ),
    ...options,
  });
  await screen.findByText('Note');
  return mounted;
};
const openSettings = async (
  layout: DatabaseViewLayout = 'list',
  options: Options = {}
) => {
  const mounted = await mountDatabase({
    fields: [note],
    records: [record],
    views: [testView({ layout })],
    ...options,
  });
  fireEvent.click(await screen.findByLabelText('View settings'));
  await screen.findByText('Fields');
  return mounted;
};
// A board or calendar that is not set up yet has a button like it of its own.
const addButton = () => {
  const settings = screen
    .queryByText('Fields')
    ?.closest<HTMLElement>('[data-slot="popover-content"]');
  return within(settings ?? document.body).queryByRole('button', {
    name: 'Add field',
  });
};
const create = async (name: string) => {
  fireEvent.click(addButton()!);
  fireEvent.change(await screen.findByPlaceholderText('Field name'), {
    target: { value: name },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
};

describe('adding a field', () => {
  it('is possible on the page of a record', async () => {
    const { nodes, mutate } = await openRecord();
    await create('Due by');
    expect(await screen.findByText('Due by')).toBeVisible();
    const { fields } = nodes.get('db') as unknown as {
      fields: Record<string, FieldAttributes>;
    };
    expect(Object.values(fields).map(({ name }) => name)).toEqual([
      'Note',
      'Due by',
    ]);
    expect(mutate).toHaveBeenCalledOnce();
  });

  it.each(['list', 'table', 'board', 'gallery', 'calendar'] as const)(
    'is possible in the settings of a %s, which stay open',
    async (layout) => {
      await openSettings(layout);
      await create('Due by');
      await waitFor(() =>
        expect(document.querySelectorAll('[data-view-field]')).toHaveLength(2)
      );
      expect(screen.getByText('Fields')).toBeInTheDocument();
      expect(screen.queryByPlaceholderText('Field name')).toBeNull();
    }
  );

  it.each([{ locked: true }, { role: 'viewer' as const }])(
    'is not offered for %o',
    async (options) => {
      await openRecord(options);
      expect(addButton()).toBeNull();
      await unmountDatabase();
      await openSettings('list', options);
      expect(addButton()).toBeNull();
    }
  );
});
