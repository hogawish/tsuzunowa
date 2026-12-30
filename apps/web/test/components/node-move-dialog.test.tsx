import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { LocalPageNode } from '@colanode/client/types';
import type { SpaceMovePreview } from '@colanode/core';
import { NodeMoveDialog } from '@colanode/ui/components/nodes/node-move-dialog';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const mocks = vi.hoisted(() => ({ spaces: [] as { id: string }[] }));
vi.mock('@tanstack/react-db', async (original) => ({
  ...(await original<object>()),
  useLiveQuery: () => ({ data: mocks.spaces }),
}));

const space = (id: string, name: string, role: string) => ({
  id,
  rootId: id,
  type: 'space',
  name,
  collaborators: { me: role },
});

const page = {
  id: 'page',
  type: 'page',
  name: 'Handbook',
  parentId: 'old',
  rootId: 'old',
} as LocalPageNode;

const ready: Extract<SpaceMovePreview, { status: 'ready' }> = {
  status: 'ready',
  approval: 'reviewed',
  itemCount: 3,
  fromSpace: 'Old',
  toSpace: 'New',
  from: ['Old'],
  to: ['New'],
  isSameSpace: false,
  invitedAbove: 0,
  shares: { people: 1, groups: 0, invitations: 0 },
  audience: {
    keep: {
      gains: [{ id: 'nia', name: 'Nia' }],
      loses: [{ id: 'olga', name: 'Olga', keepsShared: true }],
      changes: [],
    },
    remove: {
      gains: [{ id: 'nia', name: 'Nia' }],
      loses: [
        { id: 'olga', name: 'Olga', keepsShared: false },
        { id: 'otto', name: 'Otto', keepsShared: false },
      ],
      changes: [],
    },
  },
};

const open = (
  spaces: ReturnType<typeof space>[],
  preview: SpaceMovePreview = ready
) => {
  mocks.spaces = spaces;
  const execute = vi.fn(async (input: { action: string }) => ({
    success: true,
    output:
      input.action === 'list'
        ? { action: 'list', list: { items: [], nextCursor: null } }
        : input.action === 'preview'
          ? { action: input.action, result: preview }
          : {
              action: input.action,
              result: { status: 'applied', itemCount: 3 },
            },
  }));
  window.colanode = { executeMutation: execute } as never;
  const onClose = vi.fn();
  const nodes = new Map(spaces.map((item) => [item.id, item]));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={
          { userId: 'me', groupRoles: {}, collections: { nodes } } as never
        }
      >
        <NodeMoveDialog node={page} onClose={onClose} />
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  const review = async () => {
    fireEvent.change(await screen.findByLabelText('Space'), {
      target: { value: 'new' },
    });
    const button = screen.getByRole('button', { name: 'Review move here' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
  };
  return { execute, onClose, review };
};

it('offers only the Spaces this person manages', async () => {
  open([
    space('old', 'Old', 'admin'),
    space('new', 'New', 'admin'),
    space('read', 'Read', 'editor'),
  ]);
  const options = (await screen.findByLabelText('Space')).children;
  expect([...options].map((option) => option.textContent)).toEqual([
    'Old (current)',
    'New',
  ]);
});

it('offers no other Space to someone who does not manage this one', async () => {
  open([space('old', 'Old', 'editor'), space('new', 'New', 'admin')]);
  await screen.findByRole('button', { name: 'Review move here' });
  expect(screen.queryByLabelText('Space')).toBeNull();
});

it('shows who gains and loses access, and asks about shares before moving', async () => {
  const { execute, onClose, review } = open([
    space('old', 'Old', 'admin'),
    space('new', 'New', 'admin'),
  ]);
  await review();

  const move = await screen.findByRole('button', { name: 'Move to New' });
  expect(move).toBeDisabled();
  expect(screen.queryByText('Nia')).toBeNull();

  fireEvent.click(screen.getByLabelText('Keep sharing them'));
  expect(screen.getByText('Nia')).toBeVisible();
  expect(screen.getByText('Olga')).toHaveTextContent(
    'keeps the pages shared with them'
  );
  expect(screen.queryByText('Otto')).toBeNull();
  fireEvent.click(screen.getByLabelText('Stop sharing them'));
  expect(screen.getByText('Otto')).toBeVisible();

  fireEvent.click(move);
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(execute).toHaveBeenLastCalledWith({
    type: 'node.move',
    action: 'apply',
    userId: 'me',
    candidate: { nodeId: 'page', originalParentId: 'old', parentId: 'new' },
    shares: 'remove',
    approval: 'reviewed',
  });
});

it('says why a move is not possible', async () => {
  const { review } = open(
    [space('old', 'Old', 'admin'), space('new', 'New', 'admin')],
    { status: 'blocked', reason: 'parent-changed' }
  );
  await review();
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'This item has been moved in the meantime.'
  );
});
