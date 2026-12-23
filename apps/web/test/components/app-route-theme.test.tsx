import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import type { AnyRouter } from '@tanstack/react-router';
import { act, render, waitFor } from '@testing-library/react';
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
