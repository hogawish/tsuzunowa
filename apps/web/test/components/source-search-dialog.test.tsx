import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { SourceSearchDialog } from '@colanode/ui/components/documents/source-search-dialog';
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'u', workspaceId: 'w', accountId: 'a' }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    mask,
    children,
  }: {
    mask: {
      to: string;
      params: Record<string, string>;
      search?: { record?: string };
    };
    children: React.ReactNode;
  }) => {
    const href =
      mask.to.replace(/\$([A-Za-z]+)/g, (_, key: string) =>
        encodeURIComponent(mask.params[key]!)
      ) +
      (mask.search?.record
        ? '?record=' + encodeURIComponent(mask.search.record)
        : '');
    return <a href={href}>{children}</a>;
  },
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it('searches a Japanese source URL without query secrets or external fetch and opens all permitted duplicates', async () => {
  const query = vi.fn(async () => ({
    results: [
      {
        id: 'p',
        kind: 'page',
        name: 'Copy one',
        mode: 'normal',
        pageId: 'p',
        databaseId: null,
      },
      {
        id: 'r',
        kind: 'record',
        name: 'Copy two',
        mode: 'shared',
        pageId: 'pg',
        databaseId: 'db',
      },
    ],
    nextCursor: null,
  }));
  vi.stubGlobal('colanode', { executeQuery: query });
  vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });
  render(<SourceSearchDialog />);
  fireEvent.click(screen.getByRole('button', { name: 'Find by source URL' }));
  fireEvent.change(screen.getByLabelText('Source URL'), {
    target: {
      value:
        'https://notion.so/日本語-' +
        'a'.repeat(32) +
        '?token=never-persist#view',
    },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect(await screen.findByText('Copy one')).toBeVisible();
  expect(screen.getByRole('link', { name: /Copy one/ })).toHaveAttribute(
    'href',
    '/w/p'
  );
  expect(screen.getByRole('link', { name: /Copy two/ })).toHaveAttribute(
    'href',
    '/w/shared/pg/database/db?record=r'
  );
  expect(JSON.stringify(query.mock.calls)).not.toMatch(
    /never-persist|token=|#view/
  );
});
it('clears stale matches on input change and handles No result and unavailability', async () => {
  const query = vi
    .fn()
    .mockResolvedValueOnce({ results: [], nextCursor: null })
    .mockResolvedValue(null);
  vi.stubGlobal('colanode', { executeQuery: query });
  vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });
  render(<SourceSearchDialog />);
  fireEvent.click(screen.getByRole('button', { name: 'Find by source URL' }));
  fireEvent.change(screen.getByLabelText('Source URL'), {
    target: { value: 'https://notion.so/' + 'a'.repeat(32) },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect(await screen.findByText('No accessible matches.')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Source URL'), {
    target: { value: 'https://notion.so/' + 'b'.repeat(32) },
  });
  expect(screen.queryByText('No accessible matches.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  await waitFor(() =>
    expect(screen.getByText('Search is unavailable. Try again.')).toBeVisible()
  );
});
