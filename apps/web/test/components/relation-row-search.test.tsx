// Added in the Tsuzunowa fork.
import { createRequire } from 'node:module';
import type { SQLInputValue } from 'node:sqlite';

import { eq, useLiveQuery } from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { Kysely, Migrator, SqliteDialect } from 'kysely';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import { workspaceDatabaseMigrations } from '@colanode/client/databases/workspace/migrations';
import { NodeListQueryHandler } from '@colanode/client/handlers/queries/nodes/node-list';
import { RecordSearchQueryHandler } from '@colanode/client/handlers/queries/records/record-search';
import { mapNode } from '@colanode/client/lib/mappers';
import type { NodeUpdateMutationInput } from '@colanode/client/mutations';
import type { QueryInput } from '@colanode/client/queries';
import type { AppService } from '@colanode/client/services/app-service';
import type {
  LocalDatabaseViewNode,
  LocalRecordNode,
} from '@colanode/client/types';
import type {
  DatabaseViewFieldFilterAttributes,
  RelationFieldAttributes,
} from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { ViewRelationFieldFilter } from '@colanode/ui/components/databases/search/view-relation-field-filter';
import { RecordRelationValue } from '@colanode/ui/components/records/values/record-relation-value';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { RecordContext } from '@colanode/ui/contexts/record';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite'
) as typeof import('node:sqlite');

const field: RelationFieldAttributes = {
  id: 'relation',
  type: 'relation',
  name: 'Shots',
  index: 'a0',
  databaseId: 'shots',
};

let db: Kysely<WorkspaceDatabaseSchema>;
let nodes: ReturnType<typeof createNodesCollection>;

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
  const row = (id: string, name: string, databaseId = 'shots') =>
    add(id, {
      type: 'record',
      parentId: databaseId,
      databaseId,
      name,
      fields: {},
    });
  await row('opening', '夜の街の全景');
  await row('ending', '朝の街の全景');
  await row('close-up', 'Close-up');
  await row('task', 'Lighting', 'tasks');
  await add('view', {
    type: 'database_view',
    parentId: 'tasks',
    name: 'View',
    layout: 'table',
    index: 'a0',
    filters: {
      filter: {
        id: 'filter',
        type: 'field',
        fieldId: field.id,
        operator: 'is_in',
        value: [],
      },
    },
  });

  const app = {
    getWorkspace: () => ({ database: db }),
  } as unknown as AppService;
  let publish!: (event: unknown) => void;
  vi.stubGlobal('colanode', {
    executeQuery: async (input: QueryInput) => {
      if (input.type === 'record.search')
        return new RecordSearchQueryHandler(app).handleQuery(input);
      if (input.type === 'node.list')
        return new NodeListQueryHandler(app).handleQuery(input);
      throw new Error(`Unexpected query ${input.type}`);
    },
    executeMutation: async (input: NodeUpdateMutationInput) => {
      await db
        .updateTable('nodes')
        .set({
          attributes: JSON.stringify(input.attributes),
          local_revision: '2',
        })
        .where('id', '=', input.nodeId)
        .execute();
      publish({
        type: 'node.updated',
        workspace: { userId: 'user' },
        node: await read(input.nodeId),
      });
      return { success: true, output: { success: true } };
    },
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: typeof publish) => {
      publish = listener;
      return 'subscription';
    },
    unsubscribe: vi.fn(),
  });
  Element.prototype.scrollIntoView = vi.fn();
  nodes = createNodesCollection('user');
  await nodes.preload();
});

afterEach(async () => {
  cleanup();
  await nodes.cleanup();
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
        value={{ userId: 'user', collections: { nodes } } as never}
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

const RelationFilter = () => {
  const { data } = useLiveQuery((q) =>
    q.from({ nodes }).where(({ nodes }) => eq(nodes.id, 'view'))
  );
  const view = data[0] as LocalDatabaseViewNode | undefined;
  if (!view) return null;
  return (
    <DatabaseViewContext.Provider
      value={{ id: 'view', isFieldFilterOpened: () => true } as never}
    >
      <ViewRelationFieldFilter
        field={field}
        filter={view.filters!.filter as DatabaseViewFieldFilterAttributes}
      />
    </DatabaseViewContext.Provider>
  );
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
  await waitFor(
    async () =>
      expect(await read('task')).toMatchObject({
        fields: { relation: { type: 'string_array', value: ['opening'] } },
      }),
    { timeout: 3_000 }
  );
  expect(await within(container).findByText('夜の街の全景')).toBeVisible();
});

it('finds rows for a filter on a relation column, without those already chosen', async () => {
  mount(<RelationFilter />);
  fireEvent.click(await screen.findByText('No records selected'));
  await waitFor(() => expect(offered()).toHaveLength(3));

  type('街の');
  await waitFor(() => expect(offered()).toHaveLength(2));
  fireEvent.click(screen.getByRole('option', { name: /夜の街の全景/ }));
  await waitFor(
    async () =>
      expect(await read('view')).toMatchObject({
        filters: { filter: { operator: 'is_in', value: ['opening'] } },
      }),
    { timeout: 3_000 }
  );

  type('街の');
  await waitFor(() => expect(offered()).toEqual(['朝の街の全景']));
});
