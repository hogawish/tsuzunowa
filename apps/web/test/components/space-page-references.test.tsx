import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalSpaceNode } from '@colanode/client/types';
import { SpacePageReferenceLinks } from '@colanode/ui/components/spaces/space-page-references';

vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'me', workspaceId: 'workspace' }),
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

it('shows a reference that the server only learns of after the first request', async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({
      success: true,
      output: { action: 'list-space-references', pages: [] },
    })
    .mockResolvedValue({
      success: true,
      output: {
        action: 'list-space-references',
        pages: [{ id: 'page', name: 'Handbook' }],
      },
    });
  Object.assign(window, { colanode: { executeMutation: execute } });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SpacePageReferenceLinks
        space={
          {
            id: 'new',
            pageReferences: { page: true },
          } as never as LocalSpaceNode
        }
      />
    </QueryClientProvider>
  );
  expect(
    await screen.findByText('Handbook', {}, { timeout: 3000 })
  ).toBeVisible();
  expect(execute).toHaveBeenCalledTimes(2);
});
