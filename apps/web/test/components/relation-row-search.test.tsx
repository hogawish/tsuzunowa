// Added in the Tsuzunowa fork.
import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { eq, useLiveQuery } from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import { NodeListQueryHandler } from '@colanode/client/handlers/queries/nodes/node-list';
import { RecordSearchQueryHandler } from '@colanode/client/handlers/queries/records/record-search';
import { UserListQueryHandler } from '@colanode/client/handlers/queries/users/user-list';
import { UserSearchQueryHandler } from '@colanode/client/handlers/queries/users/user-search';
import { mapNode } from '@colanode/client/lib/mappers';
import type { NodeUpdateMutationInput } from '@colanode/client/mutations';
import type { QueryInput } from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import type {
  LocalDatabaseViewNode,
  LocalRecordNode,
} from '@colanode/client/types';
import type { RelationFieldAttributes } from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { createUsersCollection } from '@colanode/ui/collections/users';
import { ViewFilterAddPopover } from '@colanode/ui/components/databases/search/view-filter-add-popover';
import { ViewSearchBar } from '@colanode/ui/components/databases/search/view-search-bar';
import { View } from '@colanode/ui/components/databases/view';
import { RecordRelationValue } from '@colanode/ui/components/records/values/record-relation-value';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { useDatabaseView } from '@colanode/ui/contexts/database-view';
import { RecordContext } from '@colanode/ui/contexts/record';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { useViewRecordsQuery } from '@colanode/ui/hooks/use-view-records-query';

// Every step here goes through a database and two or three menus, which takes
// more than the usual second while other tests run beside it.
configure({ asyncUtilTimeout: 5_000 });
vi.setConfig({ testTimeout: 20_000 });

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const inUse = vi.hoisted(() => ({ filters: [] as unknown[] }));
vi.mock(import('@tanstack/react-router'), async (original) => ({
  ...(await original()),
  useNavigate: () => vi.fn(),
  useRouter: () => ({}) as never,
}));
vi.mock('@colanode/ui/hooks/use-metadata', async () => {
  const { useState } = await import('react');
  return { useMetadata: () => useState<unknown>() };
});
// The filters and the rows they leave are under test, not the table.
vi.mock('@colanode/ui/components/databases/tables/table-view', () => ({
  TableView: () => {
    const view = useDatabaseView();
    inUse.filters = view.filters;
    const { data } = useViewRecordsQuery(view.filters);
    return (
      <>
        {view.filters.length > 0 ? (
          <button onClick={view.openSearchBar}>Filter</button>
        ) : (
          <ViewFilterAddPopover>
            <button>Filter</button>
          </ViewFilterAddPopover>
        )}
        <ViewSearchBar />
        {data.map((row) => (
          <div key={row.id} data-testid="row">
            {row.name}
          </div>
        ))}
      </>
    );
  },
}));

const field: RelationFieldAttributes = {
  id: 'relation',
  type: 'relation',
  name: 'Shots',
  index: 'a0',
  databaseId: 'shots',
};

// A filter is saved half a second after the last change, which can be after the
// test. Each test has its own person, so that such a write is told apart.
let userId = 'user-0';
let db: Kysely<WorkspaceDatabaseSchema>;
let nodes: ReturnType<typeof createNodesCollection>;
let users: ReturnType<typeof createUsersCollection>;

const read = async (id: string) =>
  mapNode(
    await db
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  );

// Everything from the screen to the tables is real. Only the worker between
// them is left out.
beforeEach(async () => {
  userId = 'user-' + (Number(userId.slice(5)) + 1);
  const sqlite = new DatabaseSync(':memory:');
  db = new Kysely<WorkspaceDatabaseSchema>({
    dialect: new SqliteDialect({
      database: {
        prepare(sql) {
          const statement = sqlite.prepare(sql);
          return {
            reader: statement.columns().length > 0,
            run: (values) => statement.run(...(values as SQLInputValue[])),
            all: (values) => statement.all(...(values as SQLInputValue[])),
            iterate: (values) =>
              statement.iterate(...(values as SQLInputValue[])),
          };
        },
        close: () => sqlite.close(),
      },
    }),
  });
  const { error } = await new Migrator({
    db,
    provider: { getMigrations: async () => workspaceDatabaseMigrations },
  }).migrateToLatest();
  if (error) throw error;

  const add = (id: string, attributes: Record<string, unknown>) =>
    db
      .insertInto('nodes')
      .values({
        id,
        root_id: 'space',
        local_revision: '1',
        server_revision: '1',
        attributes: JSON.stringify(attributes),
        created_at: '2026-01-01T00:00:00.000Z',
        created_by: 'user',
      })
      .execute();
  const row = (
    id: string,
    name: string,
    databaseId = 'shots',
    fields: Record<string, unknown> = {}
  ) =>
    add(id, { type: 'record', parentId: databaseId, databaseId, name, fields });
  await row('opening', '夜の街の全景');
  await row('ending', '朝の街の全景');
  await row('close-up', 'Close-up');
  await row('task', 'Lighting', 'tasks');
  await row('task-2', 'Compositing', 'tasks', {
    relation: { type: 'string_array', value: ['opening'] },
    person: { type: 'string_array', value: ['robin'] },
    status: { type: 'string', value: 'ready' },
    note: { type: 'text', value: 'night' },
  });
  await row('task-3', 'Tracking', 'tasks', {
    relation: { type: 'string_array', value: ['ending'] },
    note: { type: 'text', value: 'morning' },
  });
  await db
    .insertInto('users')
    .values(
      ['Robin', 'Alex'].map((name) => ({
        id: name.toLowerCase(),
        email: name + '@example.com',
        name,
        avatar: null,
        custom_name: null,
        custom_avatar: null,
        role: 'collaborator' as const,
        status: 1,
        revision: '1',
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: null,
      }))
    )
    .execute();
  await add('view', {
    type: 'database_view',
    parentId: 'tasks',
    name: 'View',
    layout: 'table',
    index: 'a0',
  });

  const app = {
    getWorkspace: () => ({ database: db }),
  } as unknown as AppService;
  let revision = 1;
  const listeners = new Set<(event: unknown) => void>();
  const publish = (event: unknown) =>
    listeners.forEach((listener) => listener(event));
  vi.stubGlobal('colanode', {
    executeQuery: async (input: QueryInput) => {
      if (input.type === 'record.search')
        return new RecordSearchQueryHandler(app).handleQuery(input);
      if (input.type === 'user.search')
        return new UserSearchQueryHandler(app).handleQuery(input);
      if (input.type === 'user.list')
        return new UserListQueryHandler(app).handleQuery(input);
      if (input.type === 'node.list')
        return new NodeListQueryHandler(app).handleQuery(input);
      throw new Error(`Unexpected query ${input.type}`);
    },
    executeMutation: async (input: NodeUpdateMutationInput) => {
      if (input.userId !== userId)
        return { success: true, output: { success: true } };
      await db
        .updateTable('nodes')
        .set({
          attributes: JSON.stringify(input.attributes),
          local_revision: String(++revision),
        })
        .where('id', '=', input.nodeId)
        .execute();
      publish({
        type: 'node.updated',
        workspace: { userId },
        node: await read(input.nodeId),
      });
      return { success: true, output: { success: true } };
    },
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: typeof publish) => {
      listeners.add(listener);
      return 'subscription';
    },
    unsubscribe: vi.fn(),
  });
  Element.prototype.scrollIntoView = vi.fn();
  nodes = createNodesCollection(userId);
  await nodes.preload();
  users = createUsersCollection(userId);
  await users.preload();
});

afterEach(async () => {
  cleanup();
  await nodes.cleanup();
  await users.cleanup();
  await db.destroy();
});

const mount = (children: ReactNode) =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <WorkspaceContext.Provider
        value={{ userId, collections: { nodes, users } } as never}
      >
        {children}
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );

const RelationCell = () => {
  const { data } = useLiveQuery((q) =>
    q.from({ nodes }).where(({ nodes }) => eq(nodes.id, 'task'))
  );
  const task = data[0] as LocalRecordNode | undefined;
  if (!task) return null;
  return (
    <RecordContext.Provider value={{ ...task, canEdit: true } as never}>
      <RecordRelationValue field={field} />
    </RecordContext.Provider>
  );
};

const database = {
  id: 'tasks',
  rootId: 'space',
  role: 'editor',
  fields: [
    field,
    { id: 'person', type: 'collaborator', name: 'Person', index: 'a1' },
    {
      id: 'status',
      type: 'select',
      name: 'Status',
      index: 'a2',
      options: {
        ready: { id: 'ready', name: 'Ready', color: 'blue', index: 'a0' },
      },
    },
    { id: 'note', type: 'text', name: 'Note', index: 'a3' },
  ],
  canEdit: true,
  canCreateRecord: true,
  isLocked: false,
} as unknown as ComponentProps<typeof DatabaseContext.Provider>['value'];

const FilteredView = () => {
  const { data } = useLiveQuery((q) =>
    q.from({ nodes }).where(({ nodes }) => eq(nodes.id, 'view'))
  );
  const view = data[0] as LocalDatabaseViewNode | undefined;
  return view ? (
    <DatabaseContext.Provider value={database}>
      <View view={view} />
    </DatabaseContext.Provider>
  ) : null;
};

const saveFilter = async (filter: Record<string, unknown>) => {
  const { attributes } = await db
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', 'view')
    .executeTakeFirstOrThrow();
  await db
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify({
        ...JSON.parse(attributes),
        filters: { filter: { id: 'filter', type: 'field', ...filter } },
      }),
    })
    .where('id', '=', 'view')
    .execute();
};
const shown = () =>
  screen.queryAllByTestId('row').map((row) => row.textContent);
const everyTask = ['Lighting', 'Compositing', 'Tracking'];
const addFilter = async (name: string) => {
  await waitFor(() => expect(shown()).toEqual(everyTask));
  fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
  fireEvent.click(await screen.findByRole('option', { name }));
};

const type = (value: string) =>
  fireEvent.change(screen.getByPlaceholderText('Search records...'), {
    target: { value },
  });
const offered = () =>
  screen
    .queryAllByRole('option')
    .map(
      (option) => within(option).getByText(/./, { selector: 'p' }).textContent
    );

it('finds a row by the middle of its name and puts it in a relation column', async () => {
  const { container } = mount(<RelationCell />);
  await waitFor(() =>
    expect(
      container.querySelector('[data-slot="popover-trigger"]')
    ).toBeTruthy()
  );
  fireEvent.click(container.querySelector('[data-slot="popover-trigger"]')!);
  await waitFor(() => expect(offered()).toHaveLength(3));

  type('街の');
  await waitFor(() =>
    expect(offered()).toEqual(['夜の街の全景', '朝の街の全景'])
  );
  type('close');
  await waitFor(() => expect(offered()).toEqual(['Close-up']));
  type('nothing like it');
  await screen.findByText('No record found.');
  type('夜');
  await waitFor(() => expect(offered()).toEqual(['夜の街の全景']));

  fireEvent.click(screen.getByRole('option'));
  await waitFor(async () =>
    expect(await read('task')).toMatchObject({
      fields: { relation: { type: 'string_array', value: ['opening'] } },
    })
  );
  expect(await within(container).findByText('夜の街の全景')).toBeVisible();
});

it('chooses rows for a new filter on a relation column without touching its condition', async () => {
  mount(<FilteredView />);
  await addFilter('Shots');
  fireEvent.click(await screen.findByText('No records selected'));
  await waitFor(() => expect(offered()).toHaveLength(3));
  // Nothing is chosen yet, so nothing is left out.
  expect(shown()).toEqual(everyTask);
  expect(inUse.filters).toEqual([
    expect.objectContaining({ operator: 'is_in', value: [] }),
  ]);

  type('街の');
  await waitFor(() => expect(offered()).toHaveLength(2));
  fireEvent.click(screen.getByRole('option', { name: /夜の街の全景/ }));
  await waitFor(() => expect(shown()).toEqual(['Compositing']));
  expect(inUse.filters).toEqual([
    expect.objectContaining({ operator: 'is_in', value: ['opening'] }),
  ]);

  // A row that was chosen is not offered again.
  type('街の');
  await waitFor(() => expect(offered()).toEqual(['朝の街の全景']));
});

it('keeps a new filter on a relation column to the person who added it', async () => {
  // Two people have the view open: each has their own changes and one shared view.
  const mine = within(mount(<FilteredView />).container);
  const theirs = within(mount(<FilteredView />).container);
  const rows = (person: typeof mine) =>
    person.queryAllByTestId('row').map((row) => row.textContent);
  await waitFor(() => expect(rows(mine)).toEqual(everyTask));
  await waitFor(() => expect(rows(theirs)).toEqual(everyTask));
  const before = nodes.get('view');

  fireEvent.click(mine.getByRole('button', { name: 'Filter' }));
  fireEvent.click(await screen.findByRole('option', { name: 'Shots' }));
  fireEvent.click(await screen.findByText('No records selected'));
  fireEvent.click(await screen.findByRole('option', { name: /夜の街の全景/ }));

  await waitFor(() => expect(rows(mine)).toEqual(['Compositing']));
  expect(rows(theirs)).toEqual(everyTask);
  expect(nodes.get('view')).toEqual(before);

  fireEvent.click(
    mine.getByRole('button', { name: 'Apply to shared view', hidden: true })
  );
  await waitFor(() => expect(rows(theirs)).toEqual(['Compositing']));
  expect(nodes.get('view')).toMatchObject({
    filters: { relation: { operator: 'is_in', value: ['opening'] } },
  });
});

it.each([
  { operator: 'equals', value: '' },
  // Written when the condition was picked by hand before any row.
  { operator: 'is_in', value: '' },
])(
  'uses a relation filter saved earlier as $operator with a blank value',
  async (old) => {
    await saveFilter({ fieldId: 'relation', ...old });
    mount(<FilteredView />);
    await waitFor(() => expect(shown()).toEqual(everyTask));
    fireEvent.click(screen.getByRole('button', { name: 'Filter' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Shots' }));
    fireEvent.click(await screen.findByText('No records selected'));
    type('朝');
    await waitFor(() => expect(offered()).toEqual(['朝の街の全景']));
    fireEvent.click(screen.getByRole('option'));

    await waitFor(() => expect(shown()).toEqual(['Tracking']));
    expect(inUse.filters).toEqual([
      expect.objectContaining({ operator: 'is_in', value: ['ending'] }),
    ]);
  }
);

it('applies rows chosen in a relation filter that was saved as equals', async () => {
  await saveFilter({
    fieldId: 'relation',
    operator: 'equals',
    value: ['opening'],
  });
  mount(<FilteredView />);
  await waitFor(() => expect(shown()).toEqual(['Compositing']));
});

it('chooses people for a new filter without touching its condition', async () => {
  mount(<FilteredView />);
  await addFilter('Person');
  fireEvent.click(await screen.findByText('No collaborators selected'));
  fireEvent.click(await screen.findByRole('option', { name: /Robin/ }));
  await waitFor(() => expect(shown()).toEqual(['Compositing']));
});

it('keeps the rows with the option chosen in a new filter', async () => {
  mount(<FilteredView />);
  await addFilter('Status');
  fireEvent.click(await screen.findByText('No options selected'));
  fireEvent.click(await screen.findByRole('option', { name: /Ready/ }));
  await waitFor(() => expect(shown()).toEqual(['Compositing']));
});

it('keeps the rows with the text typed in a new filter', async () => {
  mount(<FilteredView />);
  await addFilter('Note');
  fireEvent.change(await screen.findByRole('textbox'), {
    target: { value: 'night' },
  });
  await waitFor(() => expect(shown()).toEqual(['Compositing']));
});
