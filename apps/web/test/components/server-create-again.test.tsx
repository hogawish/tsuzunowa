import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { AuthServer } from '@colanode/ui/components/auth/auth-server';

vi.mock('@tanstack/react-db', () => ({ useLiveQuery: () => ({ data: [] }) }));
vi.mock('@colanode/ui/collections', () => ({ collections: {} }));

const addServer = async () => {
  fireEvent.click(screen.getByText('Add a new server'));
  fireEvent.change(
    await screen.findByPlaceholderText('https://us.colanode.com/config'),
    { target: { value: 'https://server.example/config' } }
  );
  fireEvent.click(screen.getByRole('button', { name: 'Create' }));
};

const setup = (result: unknown) => {
  const executeMutation = vi.fn().mockResolvedValue(result);
  window.colanode = { executeMutation } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthServer onSelect={vi.fn()} />
    </QueryClientProvider>
  );
  return executeMutation;
};

it('opens the server form again after a server was added', async () => {
  const executeMutation = setup({ success: true, output: { server: {} } });

  await addServer();
  await waitFor(() =>
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  );
  await addServer();
  await waitFor(() => expect(executeMutation).toHaveBeenCalledTimes(2));
});

it('keeps the form and its address when a server cannot be added', async () => {
  const executeMutation = setup({
    success: false,
    error: { code: 'server_init_failed', message: 'Unavailable' },
  });

  await addServer();
  await waitFor(() => expect(executeMutation).toHaveBeenCalledOnce());
  expect(
    screen.getByDisplayValue('https://server.example/config')
  ).toBeInTheDocument();
});
