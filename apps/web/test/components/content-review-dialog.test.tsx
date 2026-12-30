import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { ContentReviewItem } from '@colanode/core';
import { ContentReviewDialog } from '@colanode/ui/components/reviews/content-review-dialog';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => ({ data: [] }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="#published">{children}</a>
  ),
}));

const item = (value: Partial<ContentReviewItem>): ContentReviewItem => ({
  id: `review-${value.version}`,
  version: 1,
  status: 'approved',
  name: 'Draft',
  preview: 'Reviewed body',
  targetSpaceId: 'space',
  targetSpaceName: 'Published',
  canPublish: true,
  submittedBy: 'Author',
  submittedAt: '2026-01-01T00:00:00.000Z',
  decidedBy: 'Reviewer',
  decidedAt: '2026-01-02T00:00:00.000Z',
  comment: '',
  publishedNodeId: null,
  ...value,
});
const hidden = {
  targetSpaceId: null,
  targetSpaceName: null,
  canPublish: false,
};

it('offers to publish or open only what this person can', async () => {
  const reviews = [
    item({ version: 6, status: 'published', publishedNodeId: 'copy' }),
    item({ version: 5, status: 'published', ...hidden }),
    item({ version: 4, ...hidden }),
    item({ version: 3, canPublish: false }),
    // From a server that does not say.
    item({ version: 2, canPublish: undefined }),
    item({ version: 1 }),
  ];
  window.colanode = {
    executeMutation: vi.fn(async () => ({
      success: true,
      output: { reviews, canApprove: true },
    })),
  } as never;
  render(
    <WorkspaceContext.Provider
      value={{ userId: 'user', collections: {} } as never}
    >
      <ContentReviewDialog nodeId="page" rootId="root" />
    </WorkspaceContext.Provider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Review & publish' }));
  const version = async (n: number) =>
    within(await screen.findByLabelText(`Review version ${n}`));
  const note =
    /Only someone who can edit the destination|its destination is not available/;

  for (const n of [1, 2]) {
    const card = await version(n);
    expect(card.getByRole('button')).toHaveTextContent(
      `Publish approved v${n}`
    );
    expect(card.queryByText(note)).toBeNull();
  }
  for (const n of [3, 4]) {
    const card = await version(n);
    expect(card.queryByRole('button')).toBeNull();
    expect(card.getByText(note)).toBeInTheDocument();
  }
  expect(
    (await version(3)).getByText(/Only someone who can edit/)
  ).toBeVisible();
  expect((await version(4)).getByText(/is not available to you/)).toBeVisible();
  expect((await version(3)).getByText(/Destination: Published/)).toBeVisible();
  for (const n of [4, 5])
    expect(
      (await version(n)).getByText(/Destination: a Space that you cannot open/)
    ).toBeVisible();
  expect((await version(5)).queryByRole('link')).toBeNull();
  expect((await version(6)).getByRole('link')).toHaveTextContent(
    'Open published v6'
  );
});
