import {
  createMemoryHistory,
  createRoute,
  createRouteMask,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => ({
  workspaces: new Map<
    string,
    { userId: string; workspaceId: string; localAvailable: boolean }
  >(),
  metadata: new Map<string, { value: string }>(),
  accounts: [] as { token?: string; localAvailable?: boolean }[],
  readOnDemand: false,
}));

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    workspaces: {
      get: (id: string) => fixtures.workspaces.get(id),
      map: (fn: (row: unknown) => unknown) =>
        [...fixtures.workspaces.values()].map(fn),
      entries: () => fixtures.workspaces.entries(),
    },
    metadata: fixtures.metadata,
    get accounts() {
      return fixtures.accounts;
    },
  },
}));
vi.mock('@colanode/ui/components/workspaces/workspace', () => ({
  Workspace: () => <Outlet />,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-tab', () => ({
  WorkspaceTab: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-home-container', () => ({
  WorkspaceHomeContainer: () => <p>Workspace home</p>,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-browse', () => ({
  WorkspaceBrowseHome: () => <p>Browse workspace</p>,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-unavailable', () => ({
  WorkspaceUnavailable: () => <p>Workspaces unavailable</p>,
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ readOnDemand: fixtures.readOnDemand }),
}));

import { homeRoute } from '@colanode/ui/routes/home';
import { rootRoute } from '@colanode/ui/routes/root';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';
import {
  workspaceHomeMaskRoute,
  workspaceHomeRoute,
} from '@colanode/ui/routes/workspace/home';
import {
  workspaceRedirectMaskRoute,
  workspaceRedirectRoute,
} from '@colanode/ui/routes/workspace/redirect';

const pageRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/$nodeId',
  component: () => <p>Specific page</p>,
});
const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/login',
  component: () => <p>Sign in</p>,
});
const createWorkspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/create',
  component: () => <p>New workspace</p>,
});
const routeTree = rootRoute.addChildren([
  homeRoute,
  loginRoute,
  createWorkspaceRoute,
  workspaceRoute.addChildren([
    workspaceRedirectRoute,
    workspaceHomeRoute,
    pageRoute,
  ]),
  workspaceMaskRoute.addChildren([
    workspaceRedirectMaskRoute,
    workspaceHomeMaskRoute,
  ]),
]);
const homeMask = createRouteMask({
  routeTree,
  from: '/workspace/$userId/home',
  to: '/$workspaceId/home',
  params: ({ userId }) => ({
    workspaceId: fixtures.workspaces.get(userId)!.workspaceId,
  }),
});

const open = async (path: string) => {
  const router = createRouter({
    routeTree,
    routeMasks: [homeMask],
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router} />);
  await waitFor(() => expect(router.state.status).toBe('idle'));
  return router;
};

beforeEach(() => {
  fixtures.workspaces.clear();
  fixtures.metadata.clear();
  fixtures.accounts = [];
  fixtures.workspaces.set('first', {
    userId: 'first',
    workspaceId: 'workspace-first',
    localAvailable: true,
  });
  fixtures.workspaces.set('recent', {
    userId: 'recent',
    workspaceId: 'workspace-recent',
    localAvailable: true,
  });
  fixtures.metadata.set('app.workspace', {
    value: JSON.stringify('recent'),
  });
  fixtures.metadata.set('recent.location', {
    value: JSON.stringify('/workspace/recent/last-page'),
  });
  fixtures.readOnDemand = false;
});

afterEach(cleanup);

it('opens the last-used workspace home even when a last page is saved', async () => {
  const router = await open('/');
  expect(await screen.findByText('Workspace home')).toBeVisible();
  expect(router.state.location.pathname).toBe('/workspace/recent/home');
  expect(router.history.location.pathname).toBe('/workspace-recent/home');
  expect(fixtures.metadata.get('recent.location')?.value).toBe(
    JSON.stringify('/workspace/recent/last-page')
  );
});

it('opens the browse home for a last-used on-demand workspace', async () => {
  fixtures.readOnDemand = true;
  const router = await open('/');
  expect(await screen.findByText('Browse workspace')).toBeVisible();
  expect(router.state.location.pathname).toBe('/workspace/recent/home');
});

it('uses another available workspace when the last one cannot open', async () => {
  fixtures.workspaces.get('recent')!.localAvailable = false;
  const router = await open('/');
  expect(await screen.findByText('Workspace home')).toBeVisible();
  expect(router.state.location.pathname).toBe('/workspace/first/home');
});

it('retains the unavailable workspace recovery screen', async () => {
  fixtures.workspaces.forEach((workspace) => {
    workspace.localAvailable = false;
  });
  await open('/');
  expect(await screen.findByText('Workspaces unavailable')).toBeVisible();
});

it('retains sign-in when nobody is signed in', async () => {
  fixtures.workspaces.clear();
  fixtures.accounts = [{}, { token: 't', localAvailable: false }];
  await open('/');
  expect(await screen.findByText('Sign in')).toBeVisible();
});

it('does not ask a signed-in person without a workspace to sign in', async () => {
  fixtures.workspaces.clear();
  fixtures.accounts = [{ token: 't' }];
  await open('/');
  expect(await screen.findByText('New workspace')).toBeVisible();
});

it('still opens an explicit page URL', async () => {
  const router = await open('/workspace/first/page-id');
  expect(await screen.findByText('Specific page')).toBeVisible();
  expect(router.state.location.pathname).toBe('/workspace/first/page-id');
});

it('leaves internal workspace navigation restoration available', async () => {
  const router = await open('/workspace/recent');
  expect(await screen.findByText('Specific page')).toBeVisible();
  expect(router.state.location.pathname).toBe('/workspace/recent/last-page');
});
