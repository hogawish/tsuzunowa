import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRouteMask,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  operator: true,
  backups: false,
  asked: [] as string[],
  sent: [] as object[],
}));

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    workspaces: new Map([['user', { userId: 'user', workspaceId: 'studio' }]]),
    metadata: new Map(),
  },
}));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => ({ data: undefined }),
}));
vi.mock('@colanode/ui/hooks/use-storage-title', () => ({
  useStorageTitle: () => 'Storage',
}));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'web' }),
}));
vi.mock('@colanode/ui/contexts/server', () => ({
  useServer: () => ({ domain: 'server.example', attributes: {} }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'user',
    accountId: 'account',
    workspaceId: 'studio',
    role: 'owner',
    collections: {},
  }),
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: (props: {
    breadcrumb: React.ReactNode;
    children: React.ReactNode;
  }) => (
    <main>
      <header>{props.breadcrumb}</header>
      {props.children}
    </main>
  ),
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-tab', () => ({
  WorkspaceTab: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace', async () => {
  const { SidebarSettings } =
    await import('@colanode/ui/components/layouts/sidebars/sidebar-settings');
  return {
    Workspace: () => (
      <>
        <nav>
          <SidebarSettings />
        </nav>
        <Outlet />
      </>
    ),
  };
});

import { rootRoute } from '@colanode/ui/routes/root';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';
import {
  serverAdministrationMaskRoute,
  serverAdministrationRoute,
  serverAdministrationSectionMaskRoute,
  serverAdministrationSectionRoute,
} from '@colanode/ui/routes/workspace/server-administration';

const routeTree = rootRoute.addChildren([
  workspaceRoute.addChildren([
    serverAdministrationRoute,
    serverAdministrationSectionRoute,
  ]),
  workspaceMaskRoute.addChildren([
    serverAdministrationMaskRoute,
    serverAdministrationSectionMaskRoute,
  ]),
]);
const mask = createRouteMask({
  routeTree,
  from: '/workspace/$userId/server-administration/$section',
  to: '/$workspaceId/server-administration/$section',
  params: ({ section }) => ({ workspaceId: 'studio', section }),
});

const page = '/workspace/user/server-administration';

const open = async (path: string) => {
  const router = createRouter({
    routeTree,
    routeMasks: [mask],
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  await waitFor(() => expect(router.state.status).toBe('idle'));
  return router;
};

const heading = (name: string) =>
  screen.findByRole('heading', { level: 2, name });

beforeEach(() => {
  state.operator = true;
  state.backups = false;
  state.asked = [];
  state.sent = [];
  window.colanode = {
    executeQuery: vi.fn(async (input: { type: string; operation?: string }) => {
      if (input.operation === 'management-capability')
        return {
          operation: 'management-capability',
          workspace: true,
          server: state.operator,
          backups: state.backups,
        };
      if (input.type === 'account.approvals' && input.operation === 'pending') {
        state.asked.push('approval count');
        return { operation: 'pending', page: { count: 3, accounts: [] } };
      }
      state.asked.push(input.type);
      throw new Error('Not part of this test');
    }),
    executeMutation: vi.fn(async (input: object) => {
      state.sent.push(input);
      throw new Error('Offline');
    }),
  } as never;
});
afterEach(cleanup);

it.each([
  ['general', 'General', []],
  [
    'accounts',
    'Accounts',
    [
      'account.approvals',
      'account.suspensions',
      'account.verification-settings',
      'creation.capability',
      'server-operators.get',
    ],
  ],
  ['security', 'Security', ['ip-restriction.get', 'sign-in-provider.get']],
  ['agent-access', 'Agent access', ['agent.keys']],
  ['storage-usage', 'Storage & usage', ['server.storage', 'server.usage']],
])(
  'opens %s and asks the server only for what it shows',
  async (section, title, asks) => {
    await open(`${page}/${section}`);
    await heading(title);
    expect(
      within(screen.getByRole('banner')).getByText(`Server: ${title}`)
    ).toBeVisible();
    await waitFor(() =>
      expect(
        [...new Set(state.asked)]
          .filter((type) => type !== 'approval count')
          .toSorted()
      ).toEqual(asks)
    );
  }
);

it('tells the server that the operator was here, whether or not it hears', async () => {
  await open(`${page}/general`);
  await heading('General');
  await waitFor(() =>
    expect(state.sent).toEqual([
      { type: 'server-operator.opened', accountId: 'account' },
    ])
  );
});

it('lists the five menus and counts waiting accounts on Accounts', async () => {
  await open(`${page}/general`);
  const accounts = await screen.findByRole('link', { name: /^Accounts/ });
  await waitFor(() => expect(accounts).toHaveTextContent('Accounts3'));
  expect(
    screen
      .getAllByRole('link')
      .filter((link) =>
        link.getAttribute('href')?.includes('/server-administration')
      )
      .map((link) => link.textContent)
  ).toEqual([
    'General',
    'Accounts3',
    'Security',
    'Agent access',
    'Storage & usage',
  ]);
  fireEvent.click(accounts);
  await heading('Accounts');
});

it.each([
  page,
  `${page}/unknown`,
  '/studio/server-administration',
  '/studio/server-administration/unknown',
])('leads %s to General', async (path) => {
  const router = await open(path);
  await heading('General');
  expect(router.state.location.pathname).toBe(`${page}/general`);
  expect(router.history.location.pathname).toBe(
    '/studio/server-administration/general'
  );
  expect(router.history.length).toBe(1);
});

it('reopens the same menu from the address in the address bar', async () => {
  const router = await open('/studio/server-administration/security');
  await heading('Security');
  expect(router.state.location.pathname).toBe(`${page}/security`);
});

it('names tabs after the menu, also before an old address has moved on', () => {
  const router = createRouter({ routeTree });
  const tab = (path: string) => {
    const context = router.matchRoutes(path).at(-1)!.context as {
      tab: React.ReactElement;
    };
    const { container, unmount } = render(context.tab);
    const text = container.textContent;
    unmount();
    return text;
  };
  expect(tab(`${page}/storage-usage`)).toBe('Server: Storage & usage');
  expect(tab(page)).toBe('Server: General');
});

it('shows Backups only on a server that was told about one', async () => {
  await open(`${page}/backups`);
  await screen.findByText('This server was not told about a backup.');
  expect(screen.queryByRole('link', { name: 'Backups' })).toBeNull();
  expect(state.asked).not.toContain('server.backups');
  cleanup();
  state.backups = true;
  await open(`${page}/general`);
  fireEvent.click(await screen.findByRole('link', { name: 'Backups' }));
  await heading('Backups');
  await waitFor(() => expect(state.asked).toContain('server.backups'));
});

it('shows people who do not manage the server neither menus nor panels', async () => {
  state.operator = false;
  await open(`${page}/accounts`);
  await screen.findByText('Server operator access is required.');
  expect(screen.queryByText('Server administration')).toBeNull();
  expect(state.asked).toEqual([]);
  expect(state.sent).toEqual([]);
});
