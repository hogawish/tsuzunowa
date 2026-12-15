import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ContextType } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { NodeErrorContainer } from '@colanode/ui/components/nodes/node-error-container';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const { useRootsSyncing } = vi.hoisted(() => ({
  useRootsSyncing: vi.fn(() => true),
}));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({ useRootsSyncing }));
vi.mock('@colanode/ui/contexts/server', () => ({ useChatEnabled: () => true }));

it('keeps the router error recoverable independently of workspace sync', () => {
  useRootsSyncing.mockClear();
  const reset = vi.fn();
  render(<NodeErrorContainer reset={reset} />);
  expect(screen.getByText('Could not open this content')).toBeTruthy();
  expect(screen.queryByText(/deleted|sync is pending/)).toBeNull();
  expect(useRootsSyncing).not.toHaveBeenCalled();
  screen.getByRole('button', { name: 'Try again' }).click();
  expect(reset).toHaveBeenCalledOnce();
});

it('subscribes to sync only while content is missing and opens it on arrival', async () => {
  useRootsSyncing.mockClear();
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({ getKey: (node) => node.id })
  );
  const userId = generateId(IdType.User);
  const spaceId = generateId(IdType.Space);
  render(
    <WorkspaceContext.Provider
      value={
        { userId, collections: { nodes } } as unknown as ContextType<
          typeof WorkspaceContext
        >
      }
    >
      <NodeProvider nodeId={spaceId}>Space content</NodeProvider>
    </WorkspaceContext.Provider>
  );
  expect(await screen.findByText(/Workspace sync is pending/)).toBeTruthy();
  expect(useRootsSyncing).toHaveBeenCalledWith(userId);

  await act(async () => {
    await nodes.insert({
      id: spaceId,
      rootId: spaceId,
      type: 'space',
      name: 'Synthetic space',
      collaborators: { [userId]: 'admin' },
      visibility: 'private',
    } as LocalNode).isPersisted.promise;
  });
  expect(await screen.findByText('Space content')).toBeTruthy();
  await waitFor(() => {
    expect(screen.queryByText(/Workspace sync is pending/)).toBeNull();
  });
});
