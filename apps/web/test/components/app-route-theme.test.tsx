import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import type { AnyRouter } from '@tanstack/react-router';
import { act, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { AppRouteTheme } from '@colanode/ui/components/app/app-theme-provider';

const fixture = vi.hoisted(() => ({}));
vi.mock('@colanode/ui/collections', () => ({ collections: fixture }));
vi.mock('@colanode/ui/contexts/theme', () => ({
  useTheme: () => ({ mode: 'light' }),
}));
vi.mock('@tanstack/react-router', () => ({
  useRouterState: ({
    router,
    select,
  }: {
    router: unknown;
    select: (router: unknown) => unknown;
  }) => select(router),
}));

it('resolves only the active server, honors each account override and clears on logout', async () => {
  const accounts = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: { id: string; server: string; token: string }) => item.id,
      initialData: ['a', 'b', 'c'].map((id) => ({
        id,
        server: id === 'b' ? 'old' : 'new',
        token: 'test',
      })),
    })
  );
  const workspaces = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: { userId: string; accountId: string }) => item.userId,
      initialData: ['a', 'b', 'c'].map((id) => ({ userId: id, accountId: id })),
    })
  );
  const servers = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: {
        domain: string;
        attributes: { appearance?: { theme: string } };
      }) => item.domain,
      initialData: [
        { domain: 'new', attributes: { appearance: { theme: 'tsuzunowa' } } },
        { domain: 'old', attributes: {} },
      ],
    })
  );
  const metadata = createCollection(
    localOnlyCollectionOptions({
      getKey: (item: { namespace: string; key: string; value: string }) =>
        item.namespace + '.' + item.key,
      initialData: [
        { namespace: 'c', key: 'theme.appearance', value: '"classic"' },
        { namespace: 'a', key: 'theme.font', value: '"system"' },
        { namespace: 'b', key: 'theme.font', value: '"introduction"' },
      ],
    })
  );
  Object.assign(fixture, { accounts, workspaces, servers, metadata });
  const route = (userId: string) => (
    <AppRouteTheme
      activeRouter={
        {
          matches: [{ routeId: '/workspace/$userId', params: { userId } }],
        } as unknown as AnyRouter
      }
    />
  );
  const view = render(route('unknown'));
  expect(document.documentElement).not.toHaveClass('font-introduction');
  view.rerender(route('a'));
  const check = (on: boolean) =>
    waitFor(() =>
      expect(
        document.documentElement.classList.contains('theme-tsuzunowa')
      ).toBe(on)
    );
  await check(true);
  expect(document.documentElement).not.toHaveClass('font-introduction');
  view.rerender(route('b'));
  await check(false);
  expect(document.documentElement).toHaveClass('font-introduction');
  await act(async () => {
    await metadata.insert({
      namespace: 'b',
      key: 'theme.appearance',
      value: '"tsuzunowa"',
    }).isPersisted.promise;
  });
  await check(true);
  expect(document.documentElement).toHaveClass('font-introduction');
  view.rerender(route('c'));
  await check(false);
  expect(document.documentElement).not.toHaveClass('font-introduction');
  await act(async () => {
    await metadata.delete('c.theme.appearance').isPersisted.promise;
  });
  await check(true);
  await act(async () => {
    await servers.update('new', (s) => {
      s.attributes.appearance = { theme: 'classic' };
    }).isPersisted.promise;
  });
  await check(false);
  view.rerender(route('b'));
  await check(true);
  expect(document.documentElement).toHaveClass('font-introduction');
  for (const value of ['"unknown"', 'null', '{broken']) {
    await act(async () => {
      await metadata.update('b.theme.font', (row) => {
        row.value = value;
      }).isPersisted.promise;
    });
    expect(document.documentElement).not.toHaveClass('font-introduction');
    expect(document.documentElement).toHaveClass('theme-tsuzunowa');
    await act(async () => {
      await metadata.update('b.theme.font', (row) => {
        row.value = '"introduction"';
      }).isPersisted.promise;
    });
    expect(document.documentElement).toHaveClass('font-introduction');
  }
  await act(async () => {
    await accounts.update('b', (a) => {
      a.token = '';
    }).isPersisted.promise;
  });
  await check(false);
  expect(document.documentElement).not.toHaveClass('font-introduction');
});

it('opens with the saved font, and shows a loading screen while a newly chosen font loads', async () => {
  const collection = <T extends object>(
    getKey: (item: T) => string,
    initialData: T[]
  ) => createCollection(localOnlyCollectionOptions({ getKey, initialData }));
  const metadata = collection(
    (item: { namespace: string; key: string; value: string }) =>
      item.namespace + '.' + item.key,
    [{ namespace: 'a', key: 'theme.font', value: '"introduction"' }]
  );
  Object.assign(fixture, {
    metadata,
    accounts: collection(
      (item: { id: string; server: string; token: string }) => item.id,
      [{ id: 'a', server: 'new', token: 'test' }]
    ),
    workspaces: collection(
      (item: { userId: string; accountId: string }) => item.userId,
      [{ userId: 'a', accountId: 'a' }]
    ),
    servers: collection(
      (item: { domain: string; attributes: object }) => item.domain,
      [{ domain: 'new', attributes: {} }]
    ),
  });
  const arrivals: Array<() => void> = [];
  const load = vi.fn(
    () => new Promise<void>((resolve) => arrivals.push(resolve))
  );
  Object.assign(document, { fonts: { load } });
  const choose = (value: string) =>
    act(async () => {
      await metadata.update('a.theme.font', (row) => {
        row.value = JSON.stringify(value);
      }).isPersisted.promise;
    });
  const arrive = () =>
    act(async () => arrivals.splice(0).forEach((resolve) => resolve()));
  const root = document.documentElement;
  try {
    render(
      <AppRouteTheme
        activeRouter={
          {
            matches: [
              { routeId: '/workspace/$userId', params: { userId: 'a' } },
            ],
          } as unknown as AnyRouter
        }
      />
    );
    await waitFor(() => expect(root).toHaveClass('font-introduction'));
    expect(load).not.toHaveBeenCalled();
    const status = screen.getByRole('status');
    expect(status).toBeEmptyDOMElement();

    await choose('system');
    expect(root).not.toHaveClass('font-introduction');

    await choose('introduction');
    expect(load).toHaveBeenCalled();
    expect(root).not.toHaveClass('font-introduction');
    // A short wait shows nothing, so that the screen does not flicker.
    expect(status).toBeEmptyDOMElement();
    await waitFor(() => expect(status).toHaveTextContent('Loading theme…'));
    await arrive();
    expect(root).toHaveClass('font-introduction');
    expect(status).toBeEmptyDOMElement();

    // Going back before the files arrive leaves the device font in place.
    await choose('system');
    await choose('introduction');
    await waitFor(() => expect(status).toHaveTextContent('Loading theme…'));
    await choose('system');
    expect(status).toBeEmptyDOMElement();
    await arrive();
    expect(root).not.toHaveClass('font-introduction');
  } finally {
    Reflect.deleteProperty(document, 'fonts');
  }
});
