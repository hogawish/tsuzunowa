import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalDatabaseNode } from '@colanode/client/types';
import { DatabaseSelect } from '@colanode/ui/components/databases/database-select';

// An import makes one database per table, so a workspace can hold thousands.
// Drawing them all froze the window for over a second, and nobody reads past
// the first screenful: they type a name. These pin both halves of that --
// few drawn, all of them reachable.

const fixture = vi.hoisted(() => ({ nodes: null as unknown }));

vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'a',
    workspaceId: 'demo',
    collections: { nodes: fixture.nodes },
  }),
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));

const NAMES = Array.from({ length: 400 }, (_, index) =>
  index === 399 ? 'Last table of all' : `Table ${String(index).padStart(3, '0')}`
);

beforeEach(() => {
  // jsdom has no layout, so the command palette cannot scroll to its
  // highlighted row.
  Element.prototype.scrollIntoView = vi.fn();
  fixture.nodes = createCollection(
    localOnlyCollectionOptions<LocalDatabaseNode>({
      getKey: (node) => node.id,
      initialData: NAMES.map(
        (name, index) =>
          ({
            id: `d${String(index).padStart(3, '0')}`,
            name,
            type: 'database',
          }) as LocalDatabaseNode
      ),
    })
  );
});

const openList = async () => {
  render(<DatabaseSelect id={null} onChange={() => {}} />);
  fireEvent.click(screen.getByRole('combobox'));
  await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
};

it('draws a screenful, not the whole workspace', async () => {
  await openList();

  const drawn = screen.getAllByRole('option');
  expect(drawn.length).toBeLessThanOrEqual(50);
  expect(drawn.length).toBeGreaterThan(0);
  // It says so, rather than looking like the workspace has fifty databases.
  expect(screen.getByText(/Showing 50 of 400/)).toBeTruthy();
});

it('finds one that was never drawn', async () => {
  await openList();
  expect(screen.queryByText('Last table of all')).toBeNull();

  fireEvent.change(screen.getByPlaceholderText('Search databases...'), {
    target: { value: 'last table' },
  });

  await waitFor(() => expect(screen.getByText('Last table of all')).toBeTruthy());
  expect(screen.getAllByRole('option')).toHaveLength(1);
});

it('says when a search matches nothing', async () => {
  await openList();

  fireEvent.change(screen.getByPlaceholderText('Search databases...'), {
    target: { value: 'nothing here' },
  });

  await waitFor(() => expect(screen.getByText('No databases found.')).toBeTruthy());
  expect(screen.queryAllByRole('option')).toHaveLength(0);
});

it('hands back the one that was chosen', async () => {
  const chosen: string[] = [];
  render(<DatabaseSelect id={null} onChange={(id) => chosen.push(id)} />);
  fireEvent.click(screen.getByRole('combobox'));
  await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());

  fireEvent.change(screen.getByPlaceholderText('Search databases...'), {
    target: { value: 'Table 123' },
  });
  await waitFor(() => expect(screen.getByText('Table 123')).toBeTruthy());
  fireEvent.click(screen.getByText('Table 123'));

  expect(chosen).toEqual(['d123']);
});
