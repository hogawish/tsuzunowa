import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { expect, it, vi } from 'vitest';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import { View } from '@colanode/ui/components/databases/view';
import { ViewCreateDialog } from '@colanode/ui/components/databases/view-create-dialog';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<object>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
const layout = vi.hoisted(() => ({ Shown: () => null as React.ReactNode }));
vi.mock('@colanode/ui/components/databases/list-view', () => ({
  ListView: () => <layout.Shown />,
}));
vi.mock('@colanode/ui/components/databases/tables/table-view', () => ({
  TableView: () => <layout.Shown />,
}));
layout.Shown = () => <p>{useDatabaseView().manualSort ? 'saved' : 'sorted'}</p>;

const view = (extra: Partial<LocalDatabaseViewNode>) =>
  ({
    id: 'view',
    type: 'database_view',
    name: 'View',
    parentId: 'db',
    layout: 'table',
    index: 'a0',
    manualSort: true,
    manualRowOrder: ['b', 'a'],
    ...extra,
  }) as LocalDatabaseViewNode;

const mount = (views: LocalDatabaseViewNode[], children: React.ReactNode) => {
  const insert = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <WorkspaceContext.Provider
        value={
          {
            userId: 'user',
            collections: {
              nodes: {
                insert,
                forEach: (each: (node: LocalDatabaseViewNode) => void) =>
                  views.forEach(each),
              },
            },
          } as unknown as ComponentProps<
            typeof WorkspaceContext.Provider
          >['value']
        }
      >
        <DatabaseContext.Provider
          value={
            {
              id: 'db',
              fields: [],
              canEdit: true,
            } as unknown as ComponentProps<
              typeof DatabaseContext.Provider
            >['value']
          }
        >
          {children}
        </DatabaseContext.Provider>
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  return insert;
};

const sorts = {
  s: { id: 's', fieldId: 'name', direction: 'asc' as const },
};

it.each([
  ['table', undefined, 'saved'],
  ['table', sorts, 'saved'],
  ['list', undefined, 'saved'],
  // A list has no switch between the two, so a sort someone adds counts.
  ['list', sorts, 'sorted'],
] as const)('a %s with sorts %j shows the %s order', (kind, sort, expected) => {
  const node = view({ layout: kind, sorts: sort });
  mount([node], <View view={node} />);
  expect(screen.getByText(expected)).toBeTruthy();
});

it('a new view starts in the order the database already shows', async () => {
  const insert = mount(
    [
      view({ id: 'late', index: 'a2', manualRowOrder: ['a', 'b'] }),
      view({
        id: 'embedded',
        index: 'Zz',
        inline: true,
        manualRowOrder: ['a'],
      }),
      view({ id: 'first', index: 'a1' }),
    ],
    <ViewCreateDialog open onOpenChange={() => {}} />
  );
  fireEvent.click(screen.getByRole('button', { name: /create/i }));
  await waitFor(() => expect(insert).toHaveBeenCalledTimes(1));
  expect(insert.mock.calls[0]![0]).toMatchObject({
    manualSort: true,
    manualRowOrder: ['b', 'a'],
  });
});
