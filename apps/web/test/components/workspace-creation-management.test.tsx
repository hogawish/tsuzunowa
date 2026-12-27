import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { WorkspaceCreationManagement } from '@colanode/ui/components/accounts/workspace-creation-management';

const find = async (grant: { allowed: boolean; changedAt: string | null }) => {
  window.colanode = {
    executeQuery: vi.fn(async ({ type }: { type: string }) =>
      type === 'creation.capability'
        ? true
        : { kind: 'list', page: { items: [], nextCursor: null } }
    ),
    executeMutation: vi.fn(async () => ({
      success: true,
      output: {
        action: 'lookup',
        target: {
          accountId: 'c',
          name: 'Cara',
          email: 'cara@example.com',
          active: true,
          changedBy: grant.changedAt && 'a',
          ...grant,
        },
      },
    })),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceCreationManagement accountId="a" />
    </QueryClientProvider>
  );
  fireEvent.change(await screen.findByLabelText('Account email'), {
    target: { value: 'cara@example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Find account' }));
  await screen.findByText('Cara');
};

const changedAt = '2026-01-01T00:00:00.000Z';

it.each([
  [
    { allowed: true, changedAt: null },
    'Workspace creation allowed as a server operator',
    'Revoke access',
  ],
  [{ allowed: true, changedAt }, 'Workspace creation allowed', 'Revoke access'],
  [{ allowed: false, changedAt }, 'Workspace creation blocked', 'Grant access'],
  [
    { allowed: false, changedAt: null },
    'Workspace creation blocked',
    'Grant access',
  ],
])(
  'says why an account can create Workspaces: %o',
  async (grant, text, action) => {
    await find(grant);
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByRole('button', { name: action })).toBeEnabled();
    expect(
      screen.getByText(/Server operators can create Workspaces without a grant/)
    ).toBeVisible();
  }
);
