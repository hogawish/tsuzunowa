// Added in the Tsuzunowa fork.
import { render, screen, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { SharedPageView } from '@colanode/ui/components/pages/shared-page';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    params,
    children,
  }: {
    params: { pageId: string };
    children: ReactNode;
  }) => <a href={'/shared/' + params.pageId}>{children}</a>,
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'actor', workspaceId: 'ws' }),
}));
vi.mock('@colanode/ui/hooks/use-reading-position', () => ({
  useReadingPosition: () => ({ scrollId: undefined, returning: false }),
}));
vi.mock('@colanode/ui/hooks/use-follow-block-link', () => ({
  useFollowBlockLink: () => undefined,
}));
vi.mock('@colanode/ui/components/pages/page-export', () => {
  const Wrapper = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    PageExportProvider: Wrapper,
    PageExport: Wrapper,
    PageExportSettings: () => null,
  };
});
vi.mock('@colanode/ui/components/pages/shared-page-editor', () => ({
  SharedPageEditor: () => null,
}));
vi.mock('@colanode/ui/components/pages/shared-page-document', () => ({
  SharedPageDocument: ({ renderEditor }: { renderEditor?: unknown }) => (
    <p>{renderEditor ? 'Editing enabled' : 'Read only'}</p>
  ),
}));

it('links only returned folder pages and removes access on reload without changing an explicit editor role', async () => {
  const read = (canEdit: boolean) => ({
    success: true,
    output: {
      action: 'read',
      page: {
        name: 'Guide',
        canEdit,
        pages: [
          { id: 'normal', name: 'Direct' },
          { id: 'child', name: 'Roadmap' },
        ],
        folderPaths: {
          child: [{ id: 'f', name: 'Design' }],
          unlisted: [{ id: 'other', name: 'Not shared' }],
        },
      },
    },
  });
  const executeMutation = vi
    .fn()
    .mockResolvedValueOnce(read(true))
    .mockResolvedValueOnce(read(false))
    .mockResolvedValueOnce({
      success: false,
      error: { code: 'shared_item_unavailable' },
    });
  window.colanode = { executeMutation } as never;
  const { rerender } = render(<SharedPageView pageId="root" />);
  expect(await screen.findByText('Editing enabled')).toBeInTheDocument();
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(
    screen.getByRole('link', { name: 'Design › Roadmap' })
  ).toHaveAttribute('href', '/shared/child');
  expect(screen.queryByText(/Not shared/)).toBeNull();
  rerender(<SharedPageView pageId="child" />);
  expect(await screen.findByText('Read only')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable');
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByText('Read only')).toBeNull();
});
