import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ServerSetup } from '@colanode/ui/components/auth/server-setup';

const server = { domain: window.location.host };
const config = {
  name: 'Test',
  avatar: '',
  version: '1.0.0',
  sha: 'test',
};

const show = async (options: {
  hash: string;
  answers: Record<string, object | null>;
}) => {
  window.history.replaceState(null, '', `/setup${options.hash}`);
  const fetched = vi.fn(async (url: string) => {
    const answer = options.answers[url];
    return answer
      ? new Response(JSON.stringify({ ...config, ...answer }))
      : new Response('<!doctype html><title>Tsuzunowa</title>');
  });
  vi.stubGlobal('fetch', fetched);
  const executeMutation = vi.fn(async (input: { type: string }) => ({
    success: true,
    output:
      input.type === 'server.create'
        ? { server }
        : { type: 'success', workspaces: [{ user: { id: 'user' } }] },
  }));
  window.colanode = { executeMutation } as never;

  const root = createRootRoute({ component: Outlet });
  const page = (path: string, component: () => React.ReactNode) =>
    createRoute({ getParentRoute: () => root, path, component });
  const router = createRouter({
    routeTree: root.addChildren([
      page('/setup', ServerSetup),
      page('/auth/login', () => <p>Login</p>),
      page('/workspace/$userId', () => <p>Workspace</p>),
    ]),
    history: createMemoryHistory({
      initialEntries: [`/setup${options.hash}`],
    }),
  });
  render(<RouterProvider router={router as never} />);
  return { executeMutation, router, fetched };
};

const own = `${window.location.origin}/config`;
const fill = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('registers the operator on the server that serves the page', async () => {
  const { executeMutation, router } = await show({
    hash: '#token=secret',
    answers: { [own]: { awaitingSetup: true } },
  });
  await screen.findByLabelText('Name');
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'server.create',
    url: own,
  });
  // The secret does not stay in the address.
  await waitFor(() => expect(router.state.location.hash).toBe(''));

  fill('Name', 'Operator');
  fill('Email', 'operator@example.com');
  fill('Password', 'ValidPass123!');
  fill('Confirm Password', 'ValidPass123!');
  fireEvent.click(screen.getByRole('button', { name: 'Register' }));
  await screen.findByText('Workspace');
  expect(executeMutation).toHaveBeenLastCalledWith({
    type: 'email.register',
    name: 'Operator',
    email: 'operator@example.com',
    password: 'ValidPass123!',
    server: server.domain,
    setupToken: 'secret',
  });
});

it('sends people to the login when the link was used', async () => {
  const { executeMutation } = await show({
    hash: '#token=secret',
    answers: { [own]: {} },
  });
  await screen.findByText('This server is already set up');
  expect(executeMutation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Go to login' }));
  await screen.findByText('Login');
});

it('asks for the address when the server is somewhere else', async () => {
  const other = 'http://localhost:3999/config';
  const { executeMutation } = await show({
    hash: '#token=secret',
    answers: { [other]: { awaitingSetup: true } },
  });
  fireEvent.change(await screen.findByLabelText('Server URL'), {
    target: { value: other },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByLabelText('Name');
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'server.create',
    url: other,
  });
});

it('says so when part of the link is missing', async () => {
  const { fetched } = await show({ hash: '', answers: {} });
  await screen.findByText('This link is incomplete');
  expect(fetched).not.toHaveBeenCalled();
});
