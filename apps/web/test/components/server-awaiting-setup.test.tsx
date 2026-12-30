import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AuthLayout } from '@colanode/ui/components/auth/auth-layout';
import { AppContext } from '@colanode/ui/contexts/app';

const fixture = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('@colanode/ui/collections', () => ({ collections: fixture }));
vi.mock('@colanode/ui/components/auth/auth-cancel', () => ({
  AuthCancel: () => null,
}));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  Outlet: () => <p>Sign-in form</p>,
}));

type TestServer = {
  domain: string;
  name: string;
  avatar: string;
  attributes: { awaitingSetup?: boolean };
};

const waiting = 'This server is being set up';
let answer: object | null;
const fetched = vi.fn(async () =>
  answer
    ? new Response(
        JSON.stringify({
          name: 'Test',
          avatar: '',
          version: '1.0.0',
          sha: 'test',
          ...answer,
        })
      )
    : new Response('<!doctype html>')
);

const show = (servers: TestServer[], type: 'web' | 'desktop' = 'web') => {
  const collection = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: TestServer) => item.domain,
      initialData: servers,
    })
  );
  fixture.servers = collection;
  window.colanode = {
    executeMutation: vi.fn(async () => ({ success: true, output: {} })),
  } as never;
  render(
    <AppContext.Provider value={{ type } as never}>
      <AuthLayout />
    </AppContext.Provider>
  );
  return collection;
};

beforeEach(() => {
  answer = null;
  fetched.mockClear();
  vi.stubGlobal('fetch', fetched);
});
afterEach(() => vi.unstubAllGlobals());

it('tells a first visitor that the server is being set up', async () => {
  answer = { awaitingSetup: true };
  show([]);
  await screen.findByText(waiting);
  expect(screen.queryByText('Add a server')).toBeNull();

  answer = {};
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await screen.findByText('Add a server');
});

it('leaves the way to another server open', async () => {
  answer = { awaitingSetup: true };
  show([]);
  await screen.findByText(waiting);
  fireEvent.click(screen.getByRole('button', { name: 'Use another server' }));
  await screen.findByText('Add a server');
});

it('looks for a server of its own only in a browser without servers', async () => {
  answer = { awaitingSetup: true };
  show([], 'desktop');
  await screen.findByText('Add a server');
  expect(fetched).not.toHaveBeenCalled();
});

it('shows the usual screen when the page has no server of its own', async () => {
  show([]);
  await screen.findByText('Add a server');
  await vi.waitFor(() => expect(fetched).toHaveBeenCalled());
  expect(screen.queryByText(waiting)).toBeNull();
});

it('replaces the sign-in form of a saved server until it is set up', async () => {
  const servers = show([
    {
      domain: 'new.example.com',
      name: 'New server',
      avatar: '',
      attributes: { awaitingSetup: true },
    },
  ]);
  fireEvent.click(await screen.findByText('New server'));
  await screen.findByText(waiting);
  expect(screen.queryByText('Sign-in form')).toBeNull();
  act(() => {
    servers.update('new.example.com', (item) => {
      item.attributes = {};
    });
  });
  await screen.findByText('Sign-in form');
});
