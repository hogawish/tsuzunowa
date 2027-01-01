import {
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type { LocalNode, Metadata } from '@colanode/client/types';
import { NodeMoveReviewDialog } from '@colanode/ui/components/nodes/node-move-review-dialog';
import { SpaceSidebarItem } from '@colanode/ui/components/spaces/space-sidebar-item';
import { ServerContext } from '@colanode/ui/contexts/server';

const state = vi.hoisted(() => ({
  nodes: null as unknown,
  metadata: null as unknown,
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('sonner', () => ({ toast: state.toast }));
vi.mock('@colanode/ui/collections', () => ({
  collections: {
    get metadata() {
      return state.metadata;
    },
  },
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'me',
    workspaceId: 'workspace',
    groupRoles: {},
    collections: { nodes: state.nodes },
  }),
}));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'web' }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    params,
    children,
  }: {
    params: { nodeId: string };
    children: (props: { isActive: boolean }) => ReactNode;
  }) => <a href={`/${params.nodeId}`}>{children({ isActive: false })}</a>,
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: () => null,
}));
vi.mock('@colanode/ui/components/channels/channel-sidebar-item', () => ({
  ChannelSidebarItem: ({ channel }: { channel: { name: string } }) => (
    <a className="sidebar-row">{channel.name}</a>
  ),
}));
vi.mock('@colanode/ui/components/nodes/node-delete-dialog', () => ({
  useNodeDelete: () => () => {},
  NodeDeleteDialog: () => null,
}));
vi.mock('@colanode/ui/components/pages/page-update-dialog', () => ({
  PageUpdateDialog: () => null,
}));
vi.mock('@colanode/ui/components/spaces/space-sidebar-dropdown', () => ({
  SpaceSidebarDropdown: () => null,
}));
vi.mock('@colanode/ui/components/spaces/space-page-references', () => ({
  SpacePageReferenceLinks: () => null,
}));

type Role = 'admin' | 'editor';
const ROW = 28;

const ready = {
  status: 'ready',
  approval: 'reviewed',
  itemCount: 3,
  fromSpace: 'Old',
  toSpace: 'Old',
  from: ['Old'],
  to: ['Old', 'Beta'],
  isSameSpace: true,
  invitedAbove: 0,
  shares: { people: 0, groups: 0, invitations: 0 },
  audience: {
    keep: { gains: [], loses: [], changes: [] },
    remove: { gains: [], loses: [], changes: [] },
  },
};

/**
 * Alpha, Beta (with Inner), Tasks, Files (with Plans, which holds Draft) and
 * Talk in one Space; Gamma in another.
 */
const open = ({
  old = 'admin',
  next = 'admin',
  preview = ready as object,
}: { old?: Role; next?: Role; preview?: object } = {}) => {
  const node = (
    id: string,
    type: string,
    name: string,
    parentId: string | null,
    rootId = 'old',
    more = {}
  ) => ({ id, type, name, parentId, rootId, ...more }) as unknown as LocalNode;
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (item) => item.id,
      initialData: [
        node('old', 'space', 'Old', null, 'old', {
          collaborators: { me: old },
        }),
        node('new', 'space', 'New', null, 'new', {
          collaborators: { me: next },
        }),
        node('p1', 'page', 'Alpha', 'old'),
        node('p2', 'page', 'Beta', 'old'),
        node('p3', 'page', 'Inner', 'p2'),
        node('p4', 'database', 'Tasks', 'old', 'old', { fields: {} }),
        node('p5', 'folder', 'Files', 'old'),
        node('p6', 'folder', 'Plans', 'p5'),
        node('p7', 'page', 'Draft', 'p6'),
        node('p8', 'channel', 'Talk', 'old'),
        node('q1', 'page', 'Gamma', 'new', 'new'),
      ],
    })
  );
  state.nodes = nodes;
  state.metadata = createCollection(
    localOnlyCollectionOptions<Metadata>({
      getKey: (item) => `${item.namespace}.${item.key}`,
      initialData: [],
    })
  );
  const execute = vi.fn(async (input: { type: string; action?: string }) => ({
    success: true,
    output:
      input.type === 'node.move'
        ? {
            action: input.action,
            result:
              input.action === 'preview'
                ? preview
                : { status: 'applied', itemCount: 3 },
          }
        : { success: true },
  }));
  window.colanode = { executeMutation: execute } as never;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ServerContext.Provider
        value={{ attributes: { chatEnabled: true } } as never}
      >
        {['old', 'new'].map((id) => (
          <SpaceSidebarItem key={id} space={nodes.get(id) as never} />
        ))}
        <NodeMoveReviewDialog />
      </ServerContext.Provider>
    </QueryClientProvider>
  );
  return { execute, nodes };
};

const row = async (name: string) =>
  (await screen.findByText(name)).closest('.sidebar-row')!;

const createTransfer = () => {
  const data = new Map<string, string>();
  return {
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    get types() {
      return [...data.keys()];
    },
    dropEffect: 'none',
    effectAllowed: 'all',
  };
};

const drag = async (name: string) => {
  const dataTransfer = createTransfer();
  const source = (await row(name)).closest('a')!;
  fireEvent.dragStart(source, { dataTransfer });
  const fire = async (
    type: 'dragOver' | 'dragLeave' | 'drop',
    target: string,
    part = 0.5
  ) => {
    const element = await row(target);
    const event = createEvent[type](element, { dataTransfer });
    Object.defineProperty(event, 'clientY', { value: part * ROW });
    fireEvent(element, event);
    return event.defaultPrevented;
  };
  return {
    over: (target: string, part?: number) => fire('dragOver', target, part),
    leave: (target: string) => fire('dragLeave', target),
    drop: async (target: string, part?: number) => {
      await fire('dragOver', target, part);
      await fire('drop', target, part);
    },
  };
};

const mark = () =>
  document.querySelector('[data-drop]')?.getAttribute('data-drop') ?? null;
const candidates = (execute: ReturnType<typeof open>['execute']) =>
  execute.mock.calls
    .map(([input]) => input as { type: string; candidate?: object })
    .filter(({ type }) => type === 'node.move')
    .map(({ candidate }) => candidate);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    bottom: ROW,
    height: ROW,
  } as DOMRect);
});

it('tells apart the places before, in and after a row', async () => {
  open();
  const alpha = await drag('Alpha');
  for (const [part, expected] of [
    [0.1, 'before'],
    [0.5, 'inside'],
    [0.9, 'after'],
  ] as const) {
    expect(await alpha.over('Beta', part)).toBe(true);
    expect(mark()).toBe(expected);
  }
  // Nothing goes in a database, so there is no middle.
  await alpha.leave('Beta');
  await alpha.over('Tasks', 0.45);
  expect(mark()).toBe('before');
  await alpha.leave('Tasks');
  expect(mark()).toBeNull();
  // It is already where it is.
  expect(await alpha.over('Alpha')).toBe(false);
});

it('changes the order without asking', async () => {
  const { execute } = open();
  await (await drag('Tasks')).drop('Beta', 0.1);
  await waitFor(() => expect(execute).toHaveBeenCalled());
  expect(execute.mock.calls).toEqual([
    [
      {
        type: 'space.child.reorder',
        userId: 'me',
        spaceId: 'old',
        parentId: 'old',
        childId: 'p4',
        after: 'p1',
      },
    ],
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('asks before moving a page into another, and moves it on yes', async () => {
  const { execute } = open();
  await (await drag('Alpha')).drop('Beta');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText('Move “Alpha” to Beta?')).toBeVisible();
  expect(await dialog.findByText('Old › Beta')).toBeVisible();
  expect(
    dialog.getByText('2 items inside it will move with it.')
  ).toBeVisible();
  expect(dialog.queryByText(/Will be able to see it/)).toBeNull();
  const candidate = {
    nodeId: 'p1',
    originalParentId: 'old',
    parentId: 'p2',
    after: 'last',
  };
  expect(candidates(execute)).toEqual([candidate]);

  fireEvent.click(dialog.getByRole('button', { name: 'Move' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(execute).toHaveBeenLastCalledWith({
    type: 'node.move',
    action: 'apply',
    userId: 'me',
    candidate,
    shares: 'keep',
    approval: 'reviewed',
  });
});

it('leaves everything as it is on Cancel', async () => {
  const { execute } = open();
  await (await drag('Alpha')).drop('Beta');
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(candidates(execute)).toHaveLength(1);
});

it('says who gains and loses access inside the same Space', async () => {
  open({
    preview: {
      ...ready,
      invitedAbove: 1,
      audience: {
        ...ready.audience,
        keep: {
          gains: [{ id: 'nia', name: 'Nia' }],
          loses: [{ id: 'otto', name: 'Otto', keepsShared: false }],
          changes: [],
        },
      },
    },
  });
  await (await drag('Alpha')).drop('Beta');
  expect(await screen.findByText('Nia')).toBeVisible();
  expect(screen.getByText('Otto')).toBeVisible();
  expect(
    screen.getByText(/1 person has been invited to a page above it/)
  ).toBeVisible();
});

it('opens a page held over it, and puts an item first inside', async () => {
  const { execute } = open();
  expect(screen.queryByText('Inner')).toBeNull();
  const alpha = await drag('Alpha');
  await alpha.over('Beta');
  await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
  expect(await screen.findByText('Inner')).toBeVisible();
  // One mark at a time, although one row lies inside the other.
  await alpha.over('Inner');
  expect(document.querySelectorAll('[data-drop]')).toHaveLength(1);
  await alpha.over('Beta', 0.9);
  expect(mark()).toBe('first');
  await alpha.drop('Beta', 0.9);
  await screen.findByRole('dialog');
  await waitFor(() =>
    expect(candidates(execute)).toEqual([
      expect.objectContaining({ parentId: 'p2', after: null }),
    ])
  );
});

it.each([
  ['a page', 'Alpha', 'p1', 'old'],
  ['a database', 'Tasks', 'p4', 'old'],
  ['a folder', 'Plans', 'p6', 'p5'],
])('puts %s in a folder', async (_, name, nodeId, originalParentId) => {
  const { execute } = open();
  fireEvent.click(await screen.findByRole('button', { name: 'Expand Files' }));
  const target = name === 'Plans' ? 'Beta' : 'Files';
  const item = await drag(name);
  await item.over(target);
  expect(mark()).toBe('inside');
  await item.drop(target);
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(`Move “${name}” to ${target}?`)).toBeVisible();
  await waitFor(() =>
    expect(candidates(execute)).toEqual([
      {
        nodeId,
        originalParentId,
        parentId: target === 'Files' ? 'p5' : 'p2',
        after: 'last',
      },
    ])
  );
});

it('lists what a folder holds, however deep it lies', async () => {
  open();
  expect(screen.queryByText('Plans')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Expand Files' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Expand Plans' }));
  expect(await screen.findByText('Draft')).toBeVisible();
});

it('says who sees only part of it after the move', async () => {
  open({
    preview: {
      ...ready,
      audience: {
        ...ready.audience,
        keep: {
          ...ready.audience.keep,
          lessInside: [{ id: 'otto', name: 'Otto', keepsShared: true }],
        },
      },
    },
  });
  await (await drag('Alpha')).drop('Files');
  expect(await screen.findByText('Otto')).toHaveTextContent(
    'keeps the pages shared with them'
  );
  expect(screen.getByText('Will see less of what is inside (1)')).toBeVisible();
});

it('does not open a page that was only passed over', async () => {
  open();
  const alpha = await drag('Alpha');
  await alpha.over('Beta');
  await alpha.leave('Beta');
  await act(() => new Promise((resolve) => setTimeout(resolve, 800)));
  expect(screen.queryByText('Inner')).toBeNull();
});

it('puts a reference in another Space and leaves the page', async () => {
  const { execute, nodes } = open();
  await (await drag('Alpha')).drop('Gamma', 0.9);
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByLabelText(/^Move it/)).toBeChecked();
  fireEvent.click(dialog.getByLabelText(/^Put a reference/));
  fireEvent.click(dialog.getByRole('button', { name: 'Put a reference' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(nodes.get('new')).toMatchObject({ pageReferences: { p1: true } });
  expect(nodes.get('p1')?.parentId).toBe('old');
  expect(execute.mock.calls.some(([input]) => input.action === 'apply')).toBe(
    false
  );
});

it('offers only a reference to someone who manages just the other Space', async () => {
  const { execute } = open({ old: 'editor' });
  await (await drag('Alpha')).drop('New');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByLabelText(/^Move it/)).toBeDisabled();
  expect(
    dialog.getByText('You need to manage both Spaces to move it.')
  ).toBeVisible();
  expect(dialog.getByLabelText(/^Put a reference/)).toBeChecked();
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  ['Tasks', 'database'],
  ['Files', 'folder'],
])('offers no reference to %s, and says why', async (name, type) => {
  open();
  await (await drag(name)).drop('New');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByLabelText(/^Move it/)).toBeChecked();
  expect(dialog.getByLabelText(/^Put a reference/)).toBeDisabled();
  expect(
    dialog.getByText(`Only a page can have a reference, not a ${type}.`)
  ).toBeVisible();
});

it.each<[string, Parameters<typeof open>[0], string, string, number, RegExp]>([
  [
    'edits the Space',
    { old: 'editor' },
    'Alpha',
    'Beta',
    0.5,
    /manage this Space can move/,
  ],
  [
    'edits the Space and changes the order',
    { old: 'editor' },
    'Alpha',
    'Beta',
    0.9,
    /manage this Space can change the order/,
  ],
  [
    'does not manage the other Space',
    { next: 'editor' },
    'Alpha',
    'Gamma',
    0.5,
    /manage the other Space/,
  ],
  [
    'drags a database out of a Space they edit',
    { old: 'editor' },
    'Tasks',
    'New',
    0.5,
    /manage both Spaces/,
  ],
  ['drags a page into itself', {}, 'Beta', 'Inner', 0.5, /into itself/],
  [
    'drags a folder into one inside it',
    {},
    'Files',
    'Plans',
    0.5,
    /into itself/,
  ],
  [
    'drags a channel elsewhere',
    {},
    'Talk',
    'Gamma',
    0.9,
    /Only pages, databases and folders/,
  ],
])('says why not when someone %s', async (_, roles, from, to, part, reason) => {
  const { execute } = open(roles);
  if (to === 'Inner')
    fireEvent.click(await screen.findByRole('button', { name: 'Expand Beta' }));
  if (to === 'Plans')
    fireEvent.click(
      await screen.findByRole('button', { name: 'Expand Files' })
    );
  const item = await drag(from);
  await item.over(to, part);
  expect(mark()).toBe('refused');
  await item.drop(to, part);
  await waitFor(() =>
    expect(state.toast.error).toHaveBeenCalledWith(
      expect.stringMatching(reason)
    )
  );
  expect(mark()).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(execute).not.toHaveBeenCalled();
});
