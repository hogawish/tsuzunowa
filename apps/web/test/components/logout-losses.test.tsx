import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { LogoutContainer } from '@colanode/ui/components/auth/logout-container';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => vi.fn(),
  useRouter: () => ({}),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ accountId: 'account', userId: 'user' }),
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: React.ReactNode }) => children,
}));

afterEach(() => vi.unstubAllGlobals());

const show = (changes: object) => {
  const executeQuery = vi.fn(async () => changes);
  vi.stubGlobal('colanode', { executeQuery });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <LogoutContainer />
    </QueryClientProvider>
  );
  return waitFor(() => expect(executeQuery).toHaveBeenCalled());
};

it('says how many values only this device has', async () => {
  await show({ edits: 0, files: 0, values: 2 });
  expect(
    await screen.findByText(/2 values you have not chosen yet/)
  ).toBeVisible();
  expect(screen.getByRole('button', { name: 'Logout' })).toBeEnabled();
});

it('warns of no loss when there is none', async () => {
  await show({ edits: 0, files: 0, values: 0 });
  expect(screen.getByRole('button', { name: 'Logout' })).toBeEnabled();
  expect(screen.queryByText(/lost|Only on this device/)).toBeNull();
});
