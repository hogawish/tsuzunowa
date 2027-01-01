import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import type {
  LocalNode,
  LocalSpaceNode,
  Metadata,
} from '@colanode/client/types';
import { SpaceSidebarItem } from '@colanode/ui/components/spaces/space-sidebar-item';

const fixture = vi.hoisted(() => ({
  nodes: null as unknown,
  metadata: null as unknown,
}));

vi.mock('@colanode/ui/collections', () => ({
  collections: {
    get metadata() {
      return fixture.metadata;
    },
  },
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'member',
    workspaceId: 'workspace',
    collections: { nodes: fixture.nodes },
  }),
}));
vi.mock('@colanode/ui/contexts/app', () => ({
  useApp: () => ({ type: 'desktop' }),
}));
vi.mock('@colanode/ui/components/ui/link', () => ({
  Link: ({
    children,
  }: {
    children: ReactNode | ((props: { isActive: boolean }) => ReactNode);
  }) => (
    <a href="/">
      {typeof children === 'function'
        ? children({ isActive: false })
        : children}
    </a>
  ),
}));
vi.mock('@colanode/ui/components/avatars/avatar', () => ({
  Avatar: ({ className }: { className: string }) => (
    <i data-testid="icon" className={className} />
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

const node = (id: string, parentId: string, type = 'page') =>
  ({
    id,
    name: id,
    type,
    parentId,
    rootId: 'Space',
    createdAt: '2026-12-11T00:00:00.000Z',
    createdBy: 'member',
  }) as unknown as LocalNode;

const space = {
  ...node('Space', ''),
  type: 'space',
  collaborators: { member: 'admin' },
  children: {},
} as unknown as LocalSpaceNode;

beforeEach(() => {
  fixture.nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: ({ id }) => id,
      defaultIndexType: BasicIndex,
      autoIndex: 'eager',
      initialData: [
        space,
        node('Garden', 'Space'),
        node('Beds', 'Garden'),
        node('Spring', 'Beds'),
        node('Tulips', 'Spring'),
        node('Tools', 'Garden'),
        node('Spade', 'Tools'),
        node('Seeds', 'Garden', 'database'),
        node('All seeds', 'Seeds', 'database_view'),
        node('Shed', 'Garden', 'folder'),
        node('Shelf', 'Shed'),
        node('Pots', 'Shelf'),
        node('Drafts', 'Garden'),
        node('Hidden draft', 'Drafts'),
      ],
    })
  );
  fixture.metadata = createCollection(
    localOnlyCollectionOptions<Metadata>({
      getKey: ({ key }) => key,
      initialData: [
        {
          namespace: 'sidebar-hidden:member:Space',
          key: 'Hidden draft',
          value: 'true',
          createdAt: space.createdAt,
          updatedAt: null,
        },
      ],
    })
  );
});

const toggle = (name: string) =>
  screen.getByRole('button', {
    name: new RegExp(`^((Expand|Collapse) )?${name}$`),
  });

/**
 * What the button itself shows. jsdom applies no styles, so a class that
 * depends on the rows above is refused: they lie around this row.
 */
const shown = (name: string) => {
  const button = toggle(name);
  const arrow = button.querySelector('svg')!;
  const icon = button.querySelector('[data-testid=icon]')!;
  for (const { classList } of [arrow, icon])
    expect(classList.value).not.toMatch(/group-data-|in-data-/);
  return {
    open: button.getAttribute('aria-expanded') === 'true',
    down: arrow.classList.contains('rotate-90'),
    // An open row shows its icon until it is pointed at.
    arrow: !arrow.classList.contains('hidden'),
    icon: !icon.classList.contains('hidden'),
  };
};
const closed = { open: false, down: false, arrow: true, icon: false };
const open = { open: true, down: true, arrow: false, icon: true };

it('points each arrow by its own row at every depth, whatever is open around it', async () => {
  render(<SpaceSidebarItem space={space} />);
  await screen.findByRole('button', { name: 'Expand Garden' });
  expect(shown('Space')).toEqual(open);
  expect(shown('Garden')).toEqual(closed);

  fireEvent.click(toggle('Garden'));
  expect(shown('Garden')).toEqual(open);
  for (const name of ['Beds', 'Tools', 'Seeds', 'Shed'])
    expect(shown(name)).toEqual(closed);

  fireEvent.click(toggle('Beds'));
  expect(shown('Beds')).toEqual(open);
  expect(shown('Spring')).toEqual(closed);
  expect(shown('Tools')).toEqual(closed);
  fireEvent.click(toggle('Spring'));
  expect(shown('Spring')).toEqual(open);
  expect(screen.getByText('Tulips')).toBeInTheDocument();

  fireEvent.click(toggle('Beds'));
  expect(shown('Beds')).toEqual(closed);
  expect(screen.queryByText('Spring')).not.toBeInTheDocument();
  expect(shown('Garden')).toEqual(open);

  fireEvent.click(toggle('Seeds'));
  expect(shown('Seeds')).toEqual(open);

  fireEvent.click(toggle('Shed'));
  expect(shown('Shed')).toEqual(open);
  expect(shown('Shelf')).toEqual(closed);
  fireEvent.click(toggle('Shed'));
  expect(shown('Shed')).toEqual(closed);

  fireEvent.click(toggle('Space'));
  expect(shown('Space')).toEqual(closed);
});

it('opens or closes once for each click, also when clicked quickly', async () => {
  render(<SpaceSidebarItem space={space} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Expand Garden' }));
  for (const name of ['Tools', 'Seeds', 'Shed'])
    for (const expected of [open, closed, open, closed, open]) {
      fireEvent.click(toggle(name));
      expect(shown(name)).toEqual(expected);
    }
});

it('offers no arrow on a page whose only page is hidden from the sidebar', async () => {
  render(<SpaceSidebarItem space={space} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Expand Garden' }));
  expect(screen.getByText('Drafts')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /^(Expand|Collapse) Drafts$/ })
  ).not.toBeInTheDocument();
});

it('marks a Space that is still arriving, also while it is closed', async () => {
  const mark = () => screen.queryByText('Loading space contents…');
  const { rerender } = render(<SpaceSidebarItem space={space} arriving />);
  expect(mark()).toBeInTheDocument();
  fireEvent.click(toggle('Space'));
  expect(shown('Space')).toEqual(closed);
  expect(mark()).toBeInTheDocument();
  rerender(<SpaceSidebarItem space={space} />);
  expect(mark()).not.toBeInTheDocument();
});
