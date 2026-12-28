import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ContextType } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { NodeErrorContainer } from '@colanode/ui/components/nodes/node-error-container';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useNodeAhead } from '@colanode/ui/hooks/use-node-ahead';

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

it('asks for a missing node while the workspace arrives, and again without an answer', async () => {
  vi.useFakeTimers();
  try {
    const answers = ['failed', 'ready'];
    const executeMutation = vi.fn(async () => ({
      success: true,
      output: { status: answers.shift() },
    }));
    vi.stubGlobal('colanode', { executeMutation });
    const hook = renderHook(
      ({ syncing }) => useNodeAhead('member', 'page', syncing),
      { initialProps: { syncing: false } }
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(executeMutation).not.toHaveBeenCalled();
    hook.rerender({ syncing: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(executeMutation.mock.calls).toEqual([
      [{ type: 'node.ahead.fetch', userId: 'member', nodeId: 'page' }],
      [{ type: 'node.ahead.fetch', userId: 'member', nodeId: 'page' }],
    ]);
    hook.unmount();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
