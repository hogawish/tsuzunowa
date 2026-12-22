import { render } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { WorkspaceLocationTracker } from '@colanode/ui/components/workspaces/workspace-location-tracker';

const state = vi.hoisted(() => ({
  workspace: { userId: 'first', accountId: 'account', readOnDemand: true },
  metadata: new Map<
    string,
    { namespace: string; key: string; value: string }
  >(),
}));

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    metadata: {
      get: (key: string) => state.metadata.get(key),
      insert: (row: { namespace: string; key: string; value: string }) =>
        state.metadata.set(`${row.namespace}.${row.key}`, row),
      update: (key: string, mutate: (row: { value: string }) => void) =>
        mutate(state.metadata.get(key)!),
    },
  },
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => state.workspace,
}));

beforeEach(() => {
  state.metadata.clear();
  state.workspace.userId = 'first';
});

it('remembers the selected on-demand workspace without recording page history', () => {
  state.metadata.set('first.location', {
    namespace: 'first',
    key: 'location',
    value: JSON.stringify('/workspace/first/page'),
  });
  const view = render(<WorkspaceLocationTracker />);
  expect(state.metadata.get('app.workspace')?.value).toBe('"first"');
  expect(state.metadata.get('account.workspace')?.value).toBe('"first"');

  state.workspace.userId = 'second';
  view.rerender(<WorkspaceLocationTracker />);
  expect(state.metadata.get('app.workspace')?.value).toBe('"second"');
  expect(state.metadata.get('account.workspace')?.value).toBe('"second"');
  expect(state.metadata.get('first.location')?.value).toBe(
    JSON.stringify('/workspace/first/page')
  );
  expect(state.metadata.has('second.location')).toBe(false);
});
