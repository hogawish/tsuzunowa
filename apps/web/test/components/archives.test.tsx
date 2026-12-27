import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { type ContextType, type ReactNode, useContext } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type {
  LocalNode,
  LocalSpaceNode,
  Metadata,
} from '@colanode/client/types';
import { generateId, IdType } from '@colanode/core';
import { ArchivedNotice } from '@colanode/ui/components/nodes/archived-notice';
import { ArchivesProvider } from '@colanode/ui/components/nodes/archives-provider';
import { NodeProvider } from '@colanode/ui/components/nodes/node-provider';
import { SpaceSidebarVisibilityDialog } from '@colanode/ui/components/spaces/space-sidebar-visibility-dialog';
import { NodeContext } from '@colanode/ui/contexts/node';
import { ServerContext } from '@colanode/ui/contexts/server';
import {
  SidebarVisibilityContext,
  useSpaceSidebarVisibility,
} from '@colanode/ui/contexts/sidebar-visibility';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useIsArchived } from '@colanode/ui/hooks/use-is-archived';

const state = vi.hoisted(() => ({ metadata: null as unknown }));
vi.mock('@colanode/ui/collections', () => ({
  collections: {
    get metadata() {
      return state.metadata;
    },
  },
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
vi.mock('@colanode/ui/hooks/use-roots-syncing', () => ({
  useRootsSyncing: () => false,
}));

const admin = generateId(IdType.User);
const editor = generateId(IdType.User);
const [spaceId, top, child, flagged] = [
  generateId(IdType.Space),
  generateId(IdType.Page),
  generateId(IdType.Page),
  generateId(IdType.Page),
];
const space = {
  id: spaceId,
  rootId: spaceId,
  type: 'space',
  name: 'Studio',
  visibility: 'private',
  collaborators: { [admin]: 'admin', [editor]: 'editor' },
  children: { [flagged]: { id: flagged, archived: true } },
} as unknown as LocalSpaceNode;
const page = (id: string, parentId: string, name: string) =>
  ({ id, rootId: spaceId, parentId, type: 'page', name }) as LocalNode;

const setup = () => {
  const metadata = createCollection(
    localOnlyCollectionOptions<Metadata>({
      getKey: (item) => `${item.namespace}.${item.key}`,
      initialData: [admin, editor].map((userId) => ({
        namespace: `archive.${userId}`,
        key: top,
        value: JSON.stringify({
          rootId: spaceId,
          at: '2026-12-01T12:00:00.000Z',
          by: admin,
        }),
        createdAt: '',
        updatedAt: null,
      })),
    })
  );
  state.metadata = metadata;
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (node) => node.id,
      initialData: [
        space,
        page(top, spaceId, 'Finished'),
        page(child, top, 'Chapter'),
        page(flagged, spaceId, 'Old plan'),
      ],
    })
  );
  const users = createCollection(
    localOnlyCollectionOptions<{ id: string; name: string }>({
      getKey: (user) => user.id,
      initialData: [{ id: admin, name: 'Avery' }],
    })
  );
  const show = (userId: string, children: ReactNode) =>
    render(
      <ServerContext.Provider
        value={
          { attributes: { archives: true } } as unknown as ContextType<
            typeof ServerContext
          >
        }
      >
        <WorkspaceContext.Provider
          value={
            { userId, collections: { nodes, users } } as unknown as ContextType<
              typeof WorkspaceContext
            >
          }
        >
          <ArchivesProvider userId={userId}>{children}</ArchivesProvider>
        </WorkspaceContext.Provider>
      </ServerContext.Provider>
    );
  return { metadata, nodes, show };
};

const executeMutation = vi.fn(async (input: { action?: string }) => ({
  success: true,
  output:
    input.action === 'preview'
      ? { action: 'preview', result: { itemCount: 12 } }
      : input.action === 'open'
        ? { action: 'open', status: 'ready' }
        : { action: 'apply', result: { status: 'applied' }, status: 'missing' },
}));
beforeEach(() => {
  executeMutation.mockClear();
  Object.assign(window, { colanode: { executeMutation } });
});
afterEach(cleanup);

const Page = () => {
  const context = useContext(NodeContext)!;
  return (
    <>
      <p>
        {'name' in context.node ? context.node.name : ''} as {context.role}
      </p>
      {context.archived && (
        <ArchivedNotice data={context} archived={context.archived} />
      )}
    </>
  );
};

it('is read-only inside an archive, and says how to restore it', async () => {
  const { show, metadata } = setup();
  show(
    admin,
    <NodeProvider nodeId={child}>
      <Page />
    </NodeProvider>
  );
  await screen.findByText('Chapter as viewer');
  expect(screen.getByText(/Archived with “Finished”/)).toHaveTextContent(
    /by Avery/
  );
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'node.archive',
    action: 'open',
    userId: admin,
    nodeId: child,
  });
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'node.archive',
      action: 'apply',
      userId: admin,
      nodeId: top,
      archived: false,
    })
  );
  metadata.delete(`archive.${admin}.${top}`);
  await screen.findByText('Chapter as admin');
  expect(screen.queryByText(/Archived with/)).toBeNull();
});

it('offers no restore to those who do not manage the Space', async () => {
  const { show } = setup();
  show(
    editor,
    <NodeProvider nodeId={top}>
      <Page />
    </NodeProvider>
  );
  await screen.findByText('Finished as viewer');
  expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  expect(
    screen.getByText(/Someone who manages this space can restore it/)
  ).toBeTruthy();
});

it('marks what is shown elsewhere when something above it is archived', async () => {
  const { show, nodes, metadata } = setup();
  const executeQuery = vi.fn(
    async ({ filters }: { filters: { value: string }[] }) => {
      const node = nodes.get(filters[0]!.value);
      return node ? [node] : [];
    }
  );
  Object.assign(window, { colanode: { executeMutation, executeQuery } });
  const Mark = ({ id }: { id: string }) => (
    <p>{useIsArchived(id) ? 'archived' : 'in use'}</p>
  );
  const { unmount } = show(
    admin,
    <>
      <Mark id={child} />
      <Mark id={child} />
      <Mark id={flagged} />
    </>
  );
  expect(await screen.findAllByText('archived')).toHaveLength(2);
  expect(screen.getAllByText('in use')).toHaveLength(1);
  // Two of the same are looked up once.
  expect(
    executeQuery.mock.calls.filter(
      ([{ filters }]) => filters[0]!.value === child
    )
  ).toHaveLength(1);
  metadata.delete(`archive.${admin}.${top}`);
  await waitFor(() => expect(screen.queryByText('archived')).toBeNull());
  unmount();
});

it('asks the server before it calls a link into an archive unavailable', async () => {
  const { show } = setup();
  const lost = generateId(IdType.Page);
  show(admin, <NodeProvider nodeId={lost}>Content</NodeProvider>);
  await screen.findByText(/This content is unavailable/);
  expect(executeMutation).toHaveBeenCalledWith({
    type: 'file.ahead.fetch',
    userId: admin,
    by: 'node',
    id: lost,
  });
});

const List = () => {
  const visibility = useSpaceSidebarVisibility(space);
  return (
    <SidebarVisibilityContext.Provider value={visibility}>
      <p>{[top, flagged].some(visibility.isVisible) ? 'shown' : 'left out'}</p>
      <SpaceSidebarVisibilityDialog onClose={() => {}} />
    </SidebarVisibilityContext.Provider>
  );
};

it('lists archives apart from what is only hidden, and can archive that', async () => {
  const { show } = setup();
  show(admin, <List />);
  await screen.findByText('left out');
  await screen.findByRole('button', { name: 'Restore Finished' });
  expect(screen.getByText(/by Avery/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show Old plan' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Archive Old plan' }));
  const dialog = await screen.findByRole('alertdialog');
  await within(dialog).findByText('12 items inside it are archived with it.');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Archive' }));
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'node.archive',
      action: 'apply',
      userId: admin,
      nodeId: flagged,
      archived: true,
    })
  );
  await waitFor(() =>
    expect(executeMutation).toHaveBeenCalledWith({
      type: 'space.child.archive',
      userId: admin,
      spaceId,
      childId: flagged,
      archived: false,
    })
  );
});
