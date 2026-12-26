import {
  createBrowserHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouteMask,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NodeModal } from '@colanode/ui/components/nodes/node-modal';
import { leaveNode } from '@colanode/ui/lib/leave-node';
import { overThisPage } from '@colanode/ui/lib/node-modal';

vi.mock('@colanode/ui/components/nodes/node-container', () => ({
  NodeContainer: ({ nodeId }: { nodeId: string }) => <p>In {nodeId}</p>,
}));

const mount = async (kind: 'browser' | 'memory', path: string) => {
  const root = createRootRoute({ component: Outlet });
  const workspace = createRoute({
    getParentRoute: () => root,
    path: '/workspace/$userId',
  });
  const home = createRoute({ getParentRoute: () => workspace, path: 'home' });
  const node = createRoute({
    getParentRoute: () => workspace,
    path: '$nodeId',
  });
  const modal = createRoute({
    getParentRoute: () => node,
    path: 'modal/$modalNodeId',
    component: () => <NodeModal nodeId={modal.useParams().modalNodeId} />,
  });
  const routeTree = root.addChildren([
    workspace.addChildren([home, node.addChildren([modal])]),
  ]);
  if (kind === 'browser') window.history.replaceState(null, '', path);
  const router = createRouter({
    routeTree,
    // The address shows the row alone, as it does in the app.
    routeMasks: [
      createRouteMask({
        routeTree,
        from: '/workspace/$userId/$nodeId/modal/$modalNodeId',
        to: '/workspace/$userId/$nodeId',
        params: ({ userId, modalNodeId }: Record<string, string>) => ({
          userId: userId!,
          nodeId: modalNodeId!,
        }),
      } as never),
    ],
    history:
      kind === 'browser'
        ? createBrowserHistory()
        : createMemoryHistory({ initialEntries: [path] }),
  });
  render(<RouterProvider router={router as never} />);
  const at = async (expected: string) => {
    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/workspace/user/' + expected)
    );
    await waitFor(() => expect(router.state.status).toBe('idle'));
  };
  const show = async (nodeId: string) => {
    await act(() =>
      router.navigate({ to: `/workspace/user/${nodeId}` as never })
    );
    await at(nodeId);
  };
  const open = async (host: string, id: string, state = true) => {
    await act(() =>
      router.navigate({
        to: `/workspace/user/${host}/modal/${id}` as never,
        state: state ? overThisPage : undefined,
      })
    );
    await screen.findByText('In ' + id);
  };
  const escape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: 'Escape',
    });
  const back = () => act(() => router.history.back());
  return { router, at, show, open, escape, back };
};

afterEach(cleanup);

describe.each(['browser', 'memory'] as const)('with a %s history', (kind) => {
  it('goes back in one step after any number of closed rows', async () => {
    const f = await mount(kind, '/workspace/user/before');
    await f.show('db');
    for (const row of ['a', 'b', 'c', 'd', 'e']) {
      await f.open('db', row);
      f.escape();
      await f.at('db');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    }
    f.back();
    await f.at('before');
  });

  it('closes the row on Back, and Forward shows it again', async () => {
    const f = await mount(kind, '/workspace/user/before');
    await f.show('db');
    await f.open('db', 'a');
    f.back();
    await f.at('db');
    act(() => f.router.history.forward());
    await f.at('db/modal/a');
    f.escape();
    await f.at('db');
    f.back();
    await f.at('before');
  });

  it('closes a row opened inside a row to the page, past the first one', async () => {
    const f = await mount(kind, '/workspace/user/before');
    await f.show('db');
    await f.open('db', 'a');
    await f.open('db', 'b');
    f.escape();
    await f.at('db');
    f.back();
    await f.at('before');
  });

  it('goes back once for two requests to close', async () => {
    const f = await mount(kind, '/workspace/user/before');
    await f.show('db');
    await f.open('db', 'a');
    act(() => {
      f.escape();
      leaveNode(f.router, 'user', 'a');
      f.escape();
    });
    await f.at('db');
    // Closing works again afterwards.
    await f.open('db', 'b');
    f.escape();
    await f.at('db');
    f.back();
    await f.at('before');
  });

  it('stays in the app when the row was the first thing opened', async () => {
    const f = await mount(kind, '/workspace/user/db/modal/a');
    await screen.findByText('In a');
    const go = vi.spyOn(f.router.history, 'go');
    f.escape();
    await f.at('db');
    expect(go).not.toHaveBeenCalled();
    expect(f.router.history.location.state.__TSR_index).toBe(0);
  });

  it('closes to the page when the first thing opened was a row with another in it', async () => {
    const f = await mount(kind, '/workspace/user/db/modal/a');
    await screen.findByText('In a');
    await f.open('db', 'b');
    f.escape();
    await f.at('db');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(f.router.history.location.state.__TSR_index).toBe(0);
  });

  it('keeps the page before when a row was opened over another one', async () => {
    const f = await mount(kind, '/workspace/user/elsewhere');
    await f.open('db', 'a', false);
    f.escape();
    await f.at('db');
    f.back();
    await f.at('elsewhere');
  });

  it('does not lead back to what was deleted', async () => {
    const f = await mount(kind, '/workspace/user/before');
    await f.show('db');
    await f.open('db', 'a');
    act(() => leaveNode(f.router, 'user', 'a'));
    await f.at('db');
    act(() => leaveNode(f.router, 'user', 'db'));
    await f.at('home');
    f.back();
    await f.at('before');
  });
});
