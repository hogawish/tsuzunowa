import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalDatabaseNode } from '@colanode/client/types';
import { DatabaseSelect } from '@colanode/ui/components/databases/database-select';

// An import makes one database per table, so a workspace can hold thousands.
// Drawing them all froze the window for over a second. They come a page at a
// time now -- which is only safe while every one of them stays reachable,
// including the ones a search cannot tell apart.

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

const load = (names: string[], ids?: string[]) => {
  fixture.nodes = createCollection(
    localOnlyCollectionOptions<LocalDatabaseNode>({
      getKey: (node) => node.id,
      initialData: names.map(
        (name, index) =>
          ({
            id: ids?.[index] ?? `d${String(index).padStart(3, '0')}`,
            name,
            type: 'database',
          }) as LocalDatabaseNode
      ),
    })
  );
};

const openList = (onChange: (id: string) => void = () => {}) => {
  render(<DatabaseSelect id={null} onChange={onChange} />);
  fireEvent.click(screen.getByRole('combobox'));
  return waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
};

const type = (text: string) =>
  fireEvent.change(screen.getByPlaceholderText('Search databases...'), {
    target: { value: text },
  });

const drawnNames = () =>
  screen.queryAllByRole('option').map((item) => item.textContent?.trim() ?? '');

const next = () => fireEvent.click(screen.getByLabelText('More databases'));
const previous = () =>
  fireEvent.click(screen.getByLabelText('Previous databases'));

beforeEach(() => {
  // jsdom has no layout, so the command palette cannot scroll to its
  // highlighted row.
  Element.prototype.scrollIntoView = vi.fn();
  load(Array.from({ length: 400 }, (_, index) => `Table ${index}`));
});

describe('how much is drawn', () => {
  it.each([0, 1, 49, 50, 51, 400])('draws at most a page of %i', async (n) => {
    load(Array.from({ length: n }, (_, index) => `Table ${index}`));
    await openList();

    expect(drawnNames().length).toBeLessThanOrEqual(50);
    expect(drawnNames().length).toBe(Math.min(n, 50));
  });

  it('reaches every database through the pages, once each', async () => {
    await openList();

    const seen: string[] = [];
    for (let page = 0; page < 8; page++) {
      seen.push(...drawnNames());
      if (page < 7) next();
      await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
    }

    expect(seen).toHaveLength(400);
    expect(new Set(seen).size).toBe(400);
    expect(screen.getByLabelText('More databases')).toHaveProperty(
      'disabled',
      true
    );
  });
});

describe('finding one among many that read alike', () => {
  it('pages past fifty that share a name', async () => {
    // Fifty-one called Books: no search can separate the fifty-first, so
    // the pages have to.
    load([...Array.from({ length: 51 }, () => 'Books'), 'Bookshelf']);
    await openList();
    type('books');

    await waitFor(() => expect(drawnNames()).toHaveLength(50));
    expect(screen.getByText('1–50 of 52')).toBeTruthy();

    next();
    await waitFor(() => expect(drawnNames()).toHaveLength(2));
    expect(screen.getByText('51–52 of 52')).toBeTruthy();
  });

  it('puts a name typed in full above the ones that merely contain it', async () => {
    // Fifty-one called "Tasks 2026" and one called "Tasks": every part of
    // "Tasks" matches the others too, so only exactness can lift it.
    load([...Array.from({ length: 51 }, () => 'Tasks 2026'), 'Tasks']);
    await openList();
    type('Tasks');

    await waitFor(() => expect(drawnNames()).toHaveLength(50));
    expect(drawnNames()[0]).toBe('Tasks');
  });

  it('accepts an id when the names cannot be told apart', async () => {
    load([...Array.from({ length: 51 }, () => 'Books'), '']);
    await openList();
    type('d051');

    await waitFor(() => expect(drawnNames()).toHaveLength(1));
    expect(drawnNames()[0]).toContain('Untitled');
  });

  it('names a database that has no name', async () => {
    load(['', '   ', 'Real one']);
    await openList();

    const rows = drawnNames();
    expect(rows[0]).toContain('Untitled');
    expect(rows[1]).toContain('Untitled');
    expect(rows[2]).toBe('Real one');
  });
});

describe('what the list does between uses', () => {
  it('hands back the one that was chosen, from a later page, once', async () => {
    const chosen: string[] = [];
    await openList((id) => chosen.push(id));
    next();
    await waitFor(() => expect(screen.getByText('Table 50')).toBeTruthy());

    fireEvent.click(screen.getByText('Table 50'));

    expect(chosen).toEqual(['d050']);
  });

  it('forgets the search when it closes', async () => {
    await openList();
    type('Table 123');
    await waitFor(() => expect(drawnNames()).toHaveLength(1));

    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('combobox'));

    await waitFor(() => expect(drawnNames()).toHaveLength(50));
    expect(
      screen.getByPlaceholderText('Search databases...')
    ).toHaveProperty('value', '');
  });

  it('goes back to the first page when the search changes', async () => {
    await openList();
    next();
    await waitFor(() => expect(screen.getByText('51–100 of 400')).toBeTruthy());

    type('Table');

    await waitFor(() => expect(screen.getByText('1–50 of 400')).toBeTruthy());
  });

  it('says nothing was found only when nothing was found', async () => {
    await openList();
    type('no such table');

    await waitFor(() =>
      expect(screen.getByText('No databases found.')).toBeTruthy()
    );
    expect(drawnNames()).toHaveLength(0);
  });

  it('can walk back a page', async () => {
    await openList();
    next();
    await waitFor(() => expect(screen.getByText('51–100 of 400')).toBeTruthy());

    previous();

    await waitFor(() => expect(screen.getByText('1–50 of 400')).toBeTruthy());
  });
});

describe('turning the page with the keyboard', () => {
  // The paging buttons once sat inside the command palette, where Enter
  // reached the palette instead of the button: the page did not turn, a
  // database was chosen, and the list closed. Pressing a button must do
  // what the button says and nothing else.
  it.each(['{Enter}', ' '])('turns the page on %s and chooses nothing', async (key) => {
    const chosen: string[] = [];
    const user = userEvent.setup();
    render(<DatabaseSelect id={null} onChange={(id) => chosen.push(id)} />);
    await user.click(screen.getByRole('combobox'));
    await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());

    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText('More databases'));
    await user.keyboard(key);

    await waitFor(() => expect(screen.getByText('51–100 of 400')).toBeTruthy());
    expect(chosen).toEqual([]);
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('comes back a page on Enter without choosing anything', async () => {
    const chosen: string[] = [];
    const user = userEvent.setup();
    render(<DatabaseSelect id={null} onChange={(id) => chosen.push(id)} />);
    await user.click(screen.getByRole('combobox'));
    await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());
    next();
    await waitFor(() => expect(screen.getByText('51–100 of 400')).toBeTruthy());

    await user.click(screen.getByPlaceholderText('Search databases...'));
    await user.keyboard('{ArrowDown}');
    // On a later page the back button is live, so it is the first stop.
    await user.tab();
    expect(document.activeElement).toBe(screen.getByLabelText('Previous databases'));
    await user.keyboard('{Enter}');

    await waitFor(() => expect(screen.getByText('1–50 of 400')).toBeTruthy());
    expect(chosen).toEqual([]);
  });

  it('still chooses from the list when the list itself is used', async () => {
    const chosen: string[] = [];
    const user = userEvent.setup();
    render(<DatabaseSelect id={null} onChange={(id) => chosen.push(id)} />);
    await user.click(screen.getByRole('combobox'));
    await waitFor(() => expect(screen.getByRole('listbox')).toBeTruthy());

    await user.type(screen.getByPlaceholderText('Search databases...'), 'Table 123');
    await waitFor(() => expect(drawnNames()).toHaveLength(1));
    await user.keyboard('{Enter}');

    expect(chosen).toEqual(['d123']);
  });
});

describe('telling namesakes apart', () => {
  it('ranks an id typed in full above a name that looks like one', async () => {
    load(['d002', 'Alpha', 'Books']);
    await openList();
    type('d002');

    await waitFor(() => expect(screen.queryAllByRole('option').length).toBeGreaterThan(0));
    const chosen: string[] = [];
    expect(screen.queryAllByRole('option')[0]?.textContent).toContain('Books');
    expect(chosen).toEqual([]);
  });

  it('shows the end of the id when two rows read the same', async () => {
    load(['Books', 'Books', 'Alpha']);
    await openList();

    const rows = screen.queryAllByRole('option').map((o) => o.textContent ?? '');
    expect(rows[0]).toContain('d000');
    expect(rows[1]).toContain('d001');
    expect(rows[2]).toBe('Alpha');
  });

  it('shows the end of the id on an untitled one', async () => {
    load(['', 'Alpha']);
    await openList();

    expect(screen.queryAllByRole('option')[0]?.textContent).toContain('d000');
  });

  it('shows stable identifiers for namesakes across pages and searches', async () => {
    load([
      'Books',
      ...Array.from({ length: 49 }, (_, i) => `Unique ${i}`),
      'Books',
    ]);
    const chosen: string[] = [];
    await openList((id) => chosen.push(id));
    expect(drawnNames()[0]).toContain('d000');

    next();
    await waitFor(() => expect(drawnNames()).toHaveLength(1));
    expect(drawnNames()[0]).toContain('d050');

    type('d050');
    await waitFor(() => expect(drawnNames()).toEqual(['Booksd050']));
    fireEvent.click(screen.getByRole('option'));
    expect(chosen).toEqual(['d050']);
  });

  it('uses the full ID when two namesakes share a suffix', async () => {
    load(['Books', 'Books'], ['alpha-abcdef', 'beta-abcdef']);
    await openList();
    expect(drawnNames()).toEqual(['Booksalpha-abcdef', 'Booksbeta-abcdef']);
    type('abcdef');
    await waitFor(() => expect(drawnNames()).toHaveLength(2));
    expect(drawnNames()).toEqual(['Booksalpha-abcdef', 'Booksbeta-abcdef']);
  });

  it('shows the same identifier for the selected database', async () => {
    load(['Books', 'Books'], ['alpha-123456', 'beta-654321']);
    render(<DatabaseSelect id="beta-654321" onChange={() => {}} />);
    await waitFor(() =>
      expect(screen.getByRole('combobox').textContent).toContain('654321')
    );
    fireEvent.click(screen.getByRole('combobox'));
    await waitFor(() => expect(drawnNames()).toHaveLength(2));
    type('654321');
    await waitFor(() => expect(drawnNames()).toEqual(['Books654321']));
  });
});
