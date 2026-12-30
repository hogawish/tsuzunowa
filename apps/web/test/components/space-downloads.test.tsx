import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { SpaceDownloads as Level } from '@colanode/core';
import { SpaceDownloads } from '@colanode/ui/components/spaces/space-downloads';

vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'administrator' }),
}));

afterEach(cleanup);

const show = ({
  downloads,
  refusal,
}: {
  downloads: Level | null;
  refusal?: string;
}) => {
  let current = downloads;
  const executeMutation = vi.fn(async (input: { downloads: Level }) => {
    if (refusal)
      return { success: false, error: { code: 'api_error', message: refusal } };
    current = input.downloads;
    return { success: true, output: { success: true } };
  });
  const executeQuery = vi.fn(
    async () =>
      current && {
        downloads: current,
        people: {
          everyone: { total: 12, throughPages: 2 },
          editors: { total: 5, throughPages: 0 },
          admins: { total: 1, throughPages: 0 },
        },
      }
  );
  window.colanode = {
    executeMutation,
    executeQuery,
    executeQueryAndSubscribe: executeQuery,
    unsubscribeQuery: vi.fn(),
  } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SpaceDownloads spaceId="space" />
    </QueryClientProvider>
  );
  return { executeMutation, executeQuery };
};

it('shows how many people each choice lets download, and what it cannot prevent', async () => {
  show({ downloads: 'everyone' });
  expect(
    await screen.findByLabelText(/Everyone who can see them/)
  ).toBeChecked();
  expect(screen.getByText('12 people (2 through page sharing)')).toBeTruthy();
  expect(screen.getByText('5 people')).toBeTruthy();
  expect(screen.getByText('1 person')).toBeTruthy();
  expect(screen.getByText(/does not prevent screenshots/)).toBeTruthy();
  expect(screen.getByText(/cannot read these files either/)).toBeTruthy();
});

it('saves the choice', async () => {
  const { executeMutation } = show({ downloads: 'everyone' });
  fireEvent.click(await screen.findByLabelText(/Space admins only/));
  await screen.findByText('Download setting saved.');
  expect(executeMutation).toHaveBeenCalledExactlyOnceWith({
    type: 'space.downloads.set',
    userId: 'administrator',
    spaceId: 'space',
    downloads: 'admins',
  });
  await waitFor(() =>
    expect(screen.getByLabelText(/Space admins only/)).toBeChecked()
  );
});

it('keeps showing the old choice when the server refuses', async () => {
  show({ downloads: 'editors', refusal: 'Not allowed.' });
  fireEvent.click(await screen.findByLabelText(/Everyone who can see them/));
  expect(await screen.findByRole('alert')).toHaveTextContent('Not allowed.');
  expect(screen.getByLabelText(/Editors and space admins/)).toBeChecked();
});

it('is left out for others and for an older server', async () => {
  const { executeQuery } = show({ downloads: null });
  await waitFor(() => expect(executeQuery).toHaveBeenCalled());
  expect(screen.queryByText('Downloads')).toBeNull();
});
