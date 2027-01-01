// Added in the Tsuzunowa fork.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ContextType, useContext } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalNode } from '@colanode/client/types';
import type { NodeRole } from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { EverythingBelowAccess } from '@colanode/ui/components/pages/everything-below-access';
import { NodeContext } from '@colanode/ui/contexts/node';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@colanode/ui/lib/nodes', () => ({ applyNodeTransaction: vi.fn() }));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => false,
}));

const node = (id: string, type: string, parentId?: string) =>
  ({
    id,
    type,
    parentId,
    rootId: 'space',
    name: id,
    fields: {},
    collaborators: { reader: 'viewer' },
    localRevision: '1',
    serverRevision: '1',
  }) as unknown as LocalNode;
const rows = [
  node('space', 'space'),
  node('given', 'page', 'space'),
  node('folder', 'folder', 'given'),
  node('table', 'database', 'folder'),
  node('beside', 'page', 'space'),
];

const Role = () => <span>{useContext(NodeContext)?.role}</span>;

const mount = (nodeId: string, groupRoles?: Record<string, NodeRole>) => {
  Object.assign(window, {
    colanode: {
      executeQuery: async (query: {
        filters: { field: string[]; operator: string; value: unknown }[];
      }) =>
        rows.filter((row) =>
          query.filters.every(
            ({ field, operator, value }) =>
              operator !== 'eq' ||
              (row as unknown as Record<string, unknown>)[field[0]!] === value
          )
        ),
    },
    eventBus: { subscribe: () => 'test', unsubscribe: vi.fn() },
  });
  const value = {
    userId: 'reader',
    groupRoles,
    collections: { nodes: createNodesCollection('reader') },
  } as unknown as ContextType<typeof WorkspaceContext>;
  return render(
    <WorkspaceContext.Provider value={value}>
      <NodeProvider nodeId={nodeId}>
        <Role />
      </NodeProvider>
    </WorkspaceContext.Provider>
  );
};

it.each([
  ['given', 'editor'],
  ['table', 'editor'],
  ['beside', 'viewer'],
])('opens %s as %s for somebody given one page', async (id, role) => {
  mount(id, { given: 'editor' });
  expect(await screen.findByText(role)).toBeInTheDocument();
});

it('opens everything as before for somebody given nothing', async () => {
  mount('table');
  expect(await screen.findByText('viewer')).toBeInTheDocument();
});

it('says whether a share reaches everything below and switches it', async () => {
  const save = vi.fn();
  const props = { name: 'Reader', role: 'editor', disabled: false } as const;
  const { rerender } = render(
    <EverythingBelowAccess {...props} enabled={false} save={save} />
  );
  expect(screen.getByRole('status')).toHaveTextContent(
    'Everything below · Off'
  );
  expect(screen.getByText(/including what is added later/)).toBeVisible();
  await userEvent.click(
    screen.getByRole('button', { name: 'Turn on everything below for Reader' })
  );
  expect(save).toHaveBeenLastCalledWith(true);

  rerender(<EverythingBelowAccess {...props} enabled save={save} />);
  expect(screen.getByRole('status')).toHaveTextContent('Everything below · On');
  await userEvent.click(
    screen.getByRole('button', { name: 'Turn off everything below for Reader' })
  );
  expect(save).toHaveBeenLastCalledWith(false);
});
