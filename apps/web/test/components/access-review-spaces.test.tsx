import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { AccessAttention } from '@colanode/core';
import { AccessMonitor } from '@colanode/ui/components/accounts/access-monitor';

const report: AccessAttention = {
  unusedDays: 90,
  recentDays: 30,
  guests: [],
  admins: [],
  keys: [],
  openShares: [],
  recentStrong: [],
  spacesWithFewAdmins: [
    {
      space: { id: 'hidden-id', type: 'space', name: null, hidden: true },
      admin: null,
    },
    {
      space: { id: 'open-id', type: 'space', name: 'Plans' },
      admin: { userId: 'u', name: 'Aki', email: 'aki@example.com' },
    },
  ],
};

it('lists the spaces with one active admin or none', async () => {
  const executeQuery = vi
    .fn()
    .mockResolvedValue({ operation: 'attention', report });
  window.colanode = {
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AccessMonitor accountId="account" workspaceId="workspace" />
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByText('Review access'));
  const heading = await screen.findByText(
    /^Spaces with one active Space admin/
  );
  expect(heading.textContent).toBe(
    'Spaces with one active Space admin or none (2)'
  );
  const rows = within(heading.parentElement!).getAllByRole('row').slice(1);
  expect(rows.map((row) => row.textContent)).toEqual([
    'Name hidden space · hidden-idNo active Space admin',
    'Plans spaceAki (aki@example.com)',
  ]);
});
