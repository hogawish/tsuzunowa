import {
  createMemoryHistory,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// Opening /<workspaceId>/home directly is the only way into these routes
// that does not come from inside the application, so it is the only one
// where the workspace may not be on the device yet. What the person sees
// then is the whole question: a screen they can act on, or nothing at all.

const known = vi.hoisted(() => new Map<string, string>());

vi.mock('@colanode/ui/routes/utils', () => ({
  getWorkspaceUserId: (workspaceId: string) => known.get(workspaceId),
}));
vi.mock('@colanode/ui/collections', () => ({
  collections: { workspaces: new Map() },
}));
vi.mock('@colanode/ui/components/workspaces/workspace', () => ({
  Workspace: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-tab', () => ({
  WorkspaceTab: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-home-container', () => ({
  WorkspaceHomeContainer: () => null,
}));
vi.mock('@colanode/ui/components/workspaces/workspace-browse', () => ({
  WorkspaceBrowseHome: () => null,
  WorkspaceBrowseNode: () => null,
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ readOnDemand: false }),
}));

import { rootRoute } from '@colanode/ui/routes/root';
import {
  workspaceMaskRoute,
  workspaceRoute,
} from '@colanode/ui/routes/workspace';
import {
  workspaceHomeMaskRoute,
  workspaceHomeRoute,
} from '@colanode/ui/routes/workspace/home';

const openHome = async (workspaceId: string) => {
  const routeTree = rootRoute.addChildren([
    workspaceRoute.addChildren([workspaceHomeRoute]),
    workspaceMaskRoute.addChildren([workspaceHomeMaskRoute]),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: [`/${workspaceId}/home`] }),
  });
  const screenResult = render(<RouterProvider router={router} />);
  await waitFor(() => expect(router.state.status).toBe('idle'));
  return screenResult;
};

describe('opening a workspace home URL for a workspace this device does not have', () => {
  it('does not leave the page empty', async () => {
    known.clear();
    const { container } = await openHome('wsmissing');

    // An empty page gives nothing to read and nothing to press, and no
    // error is logged either, so there is no way to tell it apart from a
    // page that is still loading.
    expect(container).not.toBeEmptyDOMElement();
  });

  it('says the workspace was not found and offers a way out', async () => {
    known.clear();
    await openHome('wsmissing');

    expect(
      await screen.findByRole('heading', { name: /workspace not found/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /go back home/i })
    ).toBeInTheDocument();
  });
});
