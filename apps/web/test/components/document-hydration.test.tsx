import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { Document } from '@colanode/ui/components/documents/document';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const query = vi.hoisted(() => ({
  state: null as { id: string; revision: string; state: string } | null,
}));
vi.mock('@colanode/ui/hooks/use-live-query', () => ({
  useLiveQuery: (input: { type: string }) => ({
    data: input.type === 'document.state.get' ? query.state : [],
    isPending: false,
  }),
}));
vi.mock('@colanode/ui/components/documents/document-editor', () => ({
  DocumentEditor: ({ canEdit }: { canEdit: boolean }) => (
    <div contentEditable={canEdit} suppressContentEditableWarning>
      Ready editor
    </div>
  ),
}));

const view = (node: LocalNode) => (
  <WorkspaceContext.Provider value={{ userId: 'member' } as never}>
    <Document node={node} canEdit />
  </WorkspaceContext.Provider>
);
it('does not expose an empty editable document while a known saved body is still syncing', () => {
  query.state = null;
  const node = { id: 'page', type: 'page', hasDocument: true } as LocalNode;
  const rendered = render(view(node));
  expect(screen.getByRole('status')).toHaveTextContent('Syncing saved content');
  expect(document.querySelector('[contenteditable="true"]')).toBeNull();
  query.state = { id: 'page', revision: '1', state: 'stored' };
  rendered.rerender(view(node));
  expect(screen.queryByRole('status')).toBeNull();
  expect(document.querySelector('[contenteditable="true"]')).not.toBeNull();
});
it('allows creating a genuinely empty document without waiting for a nonexistent remote body', () => {
  query.state = null;
  render(view({ id: 'empty', type: 'page', hasDocument: false } as LocalNode));
  expect(screen.getByText('Ready editor')).toBeInTheDocument();
  expect(document.querySelector('[contenteditable="true"]')).not.toBeNull();
});
