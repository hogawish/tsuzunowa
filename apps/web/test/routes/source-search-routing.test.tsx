import {
  createMemoryHistory,
  createRouter,
  createRoute,
  RouterProvider,
} from '@tanstack/react-router';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  type: 'web',
  userId: 'current-user',
  workspaceId: 'same-workspace',
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ ...state, accountId: 'a' }),
}));
vi.mock('@colanode/ui/contexts/server', () => ({
  useHasServer: () => true,
  useServer: () => ({ attributes: { bodySearch: true } }),
}));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: state.type }),
}));
vi.mock('@colanode/ui/contexts/layout', () => ({
  useLayout: () => ({ openInNewTab: vi.fn() }),
}));
vi.mock('@colanode/ui/routes/utils', () => ({
  getWorkspaceUserId: () => 'different-user',
}));
vi.mock('@colanode/ui/routes/workspace', async () => {
  const { createRootRoute, createRoute } =
    await import('@tanstack/react-router');
  const root = createRootRoute();
  return {
    workspaceRoute: createRoute({
      getParentRoute: () => root,
      path: '/workspace/$userId',
    }),
    workspaceMaskRoute: createRoute({
      getParentRoute: () => root,
      path: '/$workspaceId',
    }),
  };
});
vi.mock('@colanode/ui/components/pages/shared-database', () => ({
  SharedDatabasePage: ({
    databaseId,
    recordId,
    closeRecord,
  }: {
    databaseId: string;
    recordId?: string;
    closeRecord: () => void;
  }) => (
    <>
      <p data-testid="detail">
        {databaseId}/{recordId ?? 'closed'}
      </p>
      <button onClick={closeRecord}>Close detail</button>
    </>
  ),
}));
vi.mock('@colanode/ui/components/pages/shared-page', () => ({
  SharedPageView: ({ pageId }: { pageId: string }) => (
    <p data-testid="shared-page">{pageId}</p>
  ),
}));

import { BodySearchDialog } from '@colanode/ui/components/documents/body-search-dialog';
import { SourceSearchDialog } from '@colanode/ui/components/documents/source-search-dialog';
import {
  workspaceRoute,
  workspaceMaskRoute,
} from '@colanode/ui/routes/workspace';
import {
  sharedDatabaseRoute,
  sharedDatabaseMaskRoute,
} from '@colanode/ui/routes/workspace/shared-database';
import {
  sharedPageMaskRoute,
  sharedPageRoute,
} from '@colanode/ui/routes/workspace/shared-page';
const record = 'r'.repeat(26) + 'rc',
  otherRecord = 's'.repeat(26) + 'rc';
const tree = () =>
  workspaceRoute.options.getParentRoute!().addChildren([
    workspaceRoute.addChildren([
      createRoute({
        getParentRoute: () => workspaceRoute,
        path: '/home',
        component: SourceSearchDialog,
      }),
      createRoute({
        getParentRoute: () => workspaceRoute,
        path: '/search',
        component: BodySearchDialog,
      }),
      createRoute({
        getParentRoute: () => workspaceRoute,
        path: '/$nodeId',
        component: () => <p>Normal node</p>,
      }),
      sharedDatabaseRoute,
      sharedPageRoute,
    ]),
    workspaceMaskRoute.addChildren([
      sharedDatabaseMaskRoute,
      sharedPageMaskRoute,
    ]),
  ]);
afterEach(() => vi.unstubAllGlobals());

it('opens a folder-only content search result on the shared route for the active account', async () => {
  state.type = 'web';
  vi.stubGlobal('colanode', {
    executeQuery: vi.fn(async () => ({
      results: [
        {
          id: 'ordinary',
          kind: 'page',
          name: 'Normal match',
          snippet: 'needle',
        },
        {
          id: 'nested',
          kind: 'page',
          name: 'Folder match',
          snippet: 'needle',
          folderShareOnly: true,
        },
      ],
      nextCursor: null,
    })),
  });
  vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });
  const history = createMemoryHistory({
    initialEntries: ['/workspace/current-user/search'],
  });
  const router = createRouter({ routeTree: tree(), history });
  render(<RouterProvider router={router} />);
  fireEvent.click(
    await screen.findByRole('button', {
      name: 'Search page and record contents',
    })
  );
  fireEvent.change(screen.getByLabelText('Text to search for'), {
    target: { value: 'needle' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect(
    await screen.findByRole('link', { name: /Normal match/ })
  ).toHaveAttribute('href', '/same-workspace/ordinary');
  fireEvent.click(await screen.findByRole('link', { name: /Folder match/ }));
  expect(await screen.findByTestId('shared-page')).toHaveTextContent('nested');
  expect(router.state.location.pathname).toBe(
    '/workspace/current-user/shared/nested'
  );
});

it('searches by a single character and opens a shared database and row through their page', async () => {
  state.type = 'web';
  const shared = { pageId: 'parent', databaseId: 'db' };
  const executeQuery = vi.fn(async () => ({
    results: [
      { id: 'db', kind: 'database', name: '台帳', snippet: '', shared },
      { id: record, kind: 'record', name: '台帳の行', snippet: '', shared },
    ],
    nextCursor: null,
  }));
  vi.stubGlobal('colanode', { executeQuery });
  vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });
  const history = createMemoryHistory({
    initialEntries: ['/workspace/current-user/search'],
  });
  const router = createRouter({ routeTree: tree(), history });
  render(<RouterProvider router={router} />);
  fireEvent.click(
    await screen.findByRole('button', {
      name: 'Search page and record contents',
    })
  );
  const submit = screen.getByRole('button', { name: 'Search' });
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Text to search for'), {
    target: { value: '台' },
  });
  fireEvent.click(submit);
  // A name match has no passage to show, so it says what it is.
  expect(
    await screen.findByRole('link', { name: /^台帳\s*Database$/ })
  ).toBeInTheDocument();
  expect(executeQuery).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'body.search', query: '台' })
  );
  fireEvent.click(
    screen.getByRole('link', { name: /^台帳の行\s*Database row$/ })
  );
  expect(await screen.findByTestId('detail')).toHaveTextContent('db/' + record);
});

it.each(['web', 'desktop'])(
  'keeps the selected user in %s memory-router navigation, switches records and handles Back/close',
  async (type) => {
    state.type = type;
    state.userId = 'current-user';
    state.workspaceId = 'same-workspace';
    vi.stubGlobal('colanode', {
      executeQuery: vi.fn(async () => ({
        results: [
          {
            id: record,
            kind: 'record',
            name: 'Matched row',
            mode: 'shared',
            pageId: 'parent',
            databaseId: 'db',
          },
        ],
        nextCursor: null,
      })),
    });
    vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });
    const history = createMemoryHistory({
      initialEntries: ['/workspace/current-user/home'],
    });
    const router = createRouter({ routeTree: tree(), history });
    render(<RouterProvider router={router} />);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Find by source URL' })
    );
    fireEvent.change(screen.getByLabelText('Source URL'), {
      target: { value: 'https://notion.so/' + 'a'.repeat(32) },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('link', { name: /Matched row/ }));
    await waitFor(() =>
      expect(screen.getByTestId('detail')).toHaveTextContent('db/' + record)
    );
    expect(router.state.location.pathname).toBe(
      '/workspace/current-user/shared/parent/database/db'
    );
    expect(router.state.location.search).toEqual({ record });
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(() =>
      router.navigate({
        to: '/workspace/$userId/shared/$pageId/database/$databaseId',
        params: { userId: 'current-user', pageId: 'parent', databaseId: 'db' },
        search: { record: otherRecord },
      })
    );
    expect(screen.getByTestId('detail')).toHaveTextContent(otherRecord);
    await act(() => history.back());
    await waitFor(() =>
      expect(screen.getByTestId('detail')).toHaveTextContent(record)
    );
    fireEvent.click(screen.getByRole('button', { name: 'Close detail' }));
    await waitFor(() =>
      expect(screen.getByTestId('detail')).toHaveTextContent('db/closed')
    );
    expect(router.state.location.search.record).toBeUndefined();
  }
);
it('preserves a direct masked record URL through redirect and ignores malformed record IDs', async () => {
  const router = createRouter({
    routeTree: tree(),
    history: createMemoryHistory({
      initialEntries: [
        '/same-workspace/shared/parent/database/db?record=' + record,
      ],
    }),
  });
  await router.load();
  expect(router.state.location.pathname).toBe(
    '/workspace/different-user/shared/parent/database/db'
  );
  expect(router.state.location.search).toEqual({ record });
  await router.navigate({
    to: '/workspace/$userId/shared/$pageId/database/$databaseId',
    params: { userId: 'elsewhere', pageId: 'parent', databaseId: 'other' },
    search: { record: 'invalid/path' },
  });
  expect(router.state.location.search.record).toBeUndefined();
});
