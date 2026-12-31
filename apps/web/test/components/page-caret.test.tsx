import { render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalPageNode } from '@colanode/client/types';
import { PageContainer } from '@colanode/ui/components/pages/page-container';
import { ContainerContext } from '@colanode/ui/contexts/container';

const state = vi.hoisted(() => ({ autoFocus: undefined as unknown }));
vi.mock('@colanode/ui/hooks/use-kept-values', () => ({
  useKeptValues: () => [],
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'me', workspaceId: 'workspace' }),
}));
vi.mock('@colanode/ui/hooks/use-is-mobile', () => ({
  useIsMobile: () => false,
}));
vi.mock('@colanode/ui/components/pages/page-export', () => ({
  PageExport: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@colanode/ui/components/documents/document', () => ({
  Document: ({ autoFocus }: { autoFocus: unknown }) => {
    state.autoFocus = autoFocus;
    return null;
  },
}));

// The caret brings the first line into view, so it must not go into a page
// that returns to the place where it was being read, however new the page is.
it.each([
  ['a page just made', 0, false, 'start'],
  ['a page just made, on the way back to it', 0, true, false],
  ['a page from before', 3_600_000, false, false],
  ['a page from before, on the way back to it', 3_600_000, true, false],
])('decides on the caret for %s', (_, age, returning, expected) => {
  const page = {
    id: 'page',
    type: 'page',
    name: 'Page',
    createdBy: 'me',
    createdAt: new Date(Date.now() - age).toISOString(),
  } as LocalPageNode;
  render(
    <ContainerContext.Provider value={{ type: 'full', returning } as never}>
      <PageContainer page={page} role="admin" />
    </ContainerContext.Provider>
  );
  expect(state.autoFocus).toBe(expected);
});
