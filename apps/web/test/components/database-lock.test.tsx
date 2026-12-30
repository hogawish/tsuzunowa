import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { DatabaseViewLayout } from '@colanode/core';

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

const show = (options: Partial<Parameters<typeof mountDatabase>[0]>) =>
  mountDatabase({
    fields: [{ id: 'note', type: 'text', name: 'Note', index: 'a0' }],
    records: [testRecord('a', 'Shot 1')],
    ...options,
  });

it('says that a database is locked and lets an editor unlock it', async () => {
  const { nodes } = await show({ locked: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Locked' }));
  fireEvent.click(screen.getByRole('button', { name: 'Unlock database' }));
  expect(nodes.get('db')).toMatchObject({ locked: false });
  await waitFor(() => expect(screen.queryByText('Locked')).toBeNull());
});

it.each(['list', 'board', 'calendar', 'gallery', 'timeline', 'canvas'])(
  'says so in a %s too',
  async (layout) => {
    await show({
      locked: true,
      views: [testView({ layout: layout as DatabaseViewLayout })],
    });
    expect(await screen.findByText('Locked')).toBeVisible();
  }
);

it('only tells someone who cannot edit', async () => {
  await show({ locked: true, role: 'viewer' });
  expect(await screen.findByText('Locked')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Locked' })).toBeNull();
});

it.each([
  { locked: true, offered: false },
  { locked: false, offered: true },
])(
  'offers to change a column only while unlocked ($locked)',
  async ({ locked, offered }) => {
    await show({ locked });
    fireEvent.click(await screen.findByText('Note'));
    await screen.findByText('Filter');
    // Sorting only changes what this person sees.
    expect(screen.getByText('Sort ascending')).toBeVisible();
    for (const item of ['Hide in view', 'Delete field'])
      expect(screen.queryByText(item) !== null).toBe(offered);
    expect(screen.queryByText('Locked') !== null).toBe(locked);
  }
);
