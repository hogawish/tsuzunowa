// Modified in the Tsuzunowa fork.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import type { LocalPageNode } from '@colanode/client/types';
import { PageSettings } from '@colanode/ui/components/pages/page-settings';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'web' }),
}));
vi.mock(
  '@colanode/ui/components/collaborators/node-collaborator-audit',
  () => ({ NodeCollaboratorAudit: () => <span>Owner</span> })
);
vi.mock('@colanode/ui/components/nodes/node-delete-dialog', () => ({
  useNodeDelete: () => () => {},
  NodeDeleteDialog: () => null,
}));
vi.mock('@colanode/ui/components/pages/page-update-dialog', () => ({
  PageUpdateDialog: () => null,
}));
vi.mock('@colanode/ui/components/pages/page-unused-images-dialog', () => ({
  PageUnusedImagesDialog: () => null,
}));
vi.mock('@colanode/ui/components/pages/notion-import-dialog', () => ({
  NotionImportDialog: () => null,
}));
vi.mock('@colanode/ui/components/pages/page-export', () => ({
  PageExportMenuItem: () => null,
}));

it.each(['Escape', 'Close', 'Revoked'])(
  'closes Share with %s without leaving the settings menu or a pointer lock',
  async (close) => {
    window.colanode = {
      executeMutation: vi.fn(async () => ({
        success: true,
        output: { action: 'list', viewers: [], invitations: [] },
      })),
      executeQuery: vi.fn(async () => ({ groups: [], grants: [] })),
    } as never;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const settings = (role: 'admin' | 'viewer') => (
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider
          value={
            {
              userId: 'owner',
              workspaceId: 'workspace',
              accountId: 'account',
              role: 'owner',
            } as never
          }
        >
          <PageSettings
            page={
              {
                id: 'page',
                name: 'Page',
                createdBy: 'owner',
                createdAt: '2026-12-01T00:00:00Z',
              } as LocalPageNode
            }
            role={role}
          />
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    );
    const { rerender } = render(settings('admin'));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Page settings' }));
    await user.click(
      await screen.findByRole('menuitem', { name: 'Share page' })
    );
    await screen.findByRole('dialog');
    if (close === 'Revoked') {
      rerender(settings('viewer'));
      expect(screen.queryByRole('dialog')).toBeNull();
      rerender(settings('admin'));
      expect(screen.queryByRole('dialog')).toBeNull();
    } else if (close === 'Escape') await user.keyboard('{Escape}');
    else
      await user.click(
        screen.getByRole('button', { name: 'Close', exact: true })
      );
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    );
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    );
    expect(document.body.style.pointerEvents).not.toBe('none');
    await user.click(screen.getByRole('button', { name: 'Page settings' }));
    await screen.findByRole('menu');
  }
);
