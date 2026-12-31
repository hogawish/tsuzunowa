import { eq, useLiveQuery } from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { DndProvider } from 'react-dnd';
import { expect, vi } from 'vitest';

import { buildRecordComparator, mergeEdit } from '@colanode/client/lib';
import type { RankedRecordsQueryInput } from '@colanode/client/queries';
import type { FieldAttributes, FieldValue, NodeRole } from '@colanode/core';
import { createNodesCollection } from '@colanode/ui/collections/nodes';
import { createUsersCollection } from '@colanode/ui/collections/users';
import { Database } from '@colanode/ui/components/databases/database';
import { DatabaseViews } from '@colanode/ui/components/databases/database-views';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { HTML5Backend } from '@colanode/ui/lib/dnd-backend';

const base = {
  rootId: 'space',
  createdAt: '2026-01-01T00:00:00.000Z',
  createdBy: 'user',
  updatedAt: null as string | null,
  updatedBy: null as string | null,
  localRevision: '0',
  serverRevision: '0',
};
const users = [
  { id: 'user', name: 'Alice', email: 'alice@example.com', avatar: null },
  { id: 'other', name: 'Bob', email: 'bob@example.com', avatar: null },
];

export const testRecord = (
  id: string,
  name: string,
  fields: Record<string, FieldValue> = {},
  values: Partial<typeof base> = {}
) => ({
  ...base,
  ...values,
  id,
  type: 'record',
  parentId: 'db',
  databaseId: 'db',
  name,
  fields,
});

export const testView = (values: object = {}) => ({
  ...base,
  id: 'view',
  type: 'database_view',
  parentId: 'db',
  name: 'Main',
  layout: 'table',
  index: 'a0',
  ...values,
});

const open: { cleanup: () => Promise<void> }[] = [];

/** Puts back what `mountDatabase` replaced. Call it after each test. */
export const unmountDatabase = async () => {
  cleanup();
  for (const collection of open.splice(0)) await collection.cleanup();
  vi.unstubAllGlobals();
};

/**
 * Shows a database with the real collections, contexts and router. Only the
 * worker is made up: it accepts every write and reports it as saved.
 */
export const mountDatabase = async ({
  children = <DatabaseViews />,
  fields = [],
  records = [],
  views = [testView()],
  role = 'admin',
  locked = false,
  unread = false,
  others = [],
  query,
}: {
  children?: ReactNode;
  fields?: FieldAttributes[];
  records?: ReturnType<typeof testRecord>[];
  views?: ReturnType<typeof testView>[];
  role?: NodeRole;
  locked?: boolean;
  /** Leave the rows for the view to read, as in a browser opened just now. */
  unread?: boolean;
  /** Databases beside the one that is shown. */
  others?: object[];
  /** Answers what the made up worker does not. */
  query?: (input: { type: string }) => unknown;
}) => {
  const database = {
    ...base,
    id: 'db',
    type: 'database',
    name: 'Shots',
    parentId: 'space',
    fields: Object.fromEntries(fields.map((field) => [field.id, field])),
    locked,
  };
  const saved = new Map<string, object>(
    [
      database,
      ...views,
      ...records,
      ...others.map((node) => ({ ...base, ...node }) as typeof database),
    ].map((node) => [node.id, node])
  );
  const listeners = new Set<(event: unknown) => void>();
  const publish = (type: string, node: object) =>
    listeners.forEach((listener) =>
      listener({ type, workspace: { userId: 'user' }, node })
    );
  let revision = 0;
  const mutate = vi.fn(
    async (input: {
      type: string;
      nodeId: string;
      duplicateId?: string;
      before?: object;
      attributes?: object;
    }) => {
      const write = (id: string, values: object) => {
        const type = saved.has(id) ? 'node.updated' : 'node.created';
        const node = {
          ...base,
          ...saved.get(id),
          ...values,
          id,
          localRevision: String(++revision),
        };
        saved.set(id, node);
        publish(type, node);
      };
      if (input.type === 'node.create' || input.type === 'node.update')
        write(
          input.nodeId,
          input.before
            ? mergeEdit(
                saved.get(input.nodeId)!,
                input.before,
                input.attributes!
              )
            : input.attributes!
        );
      if (input.type === 'node.duplicate') {
        write(input.duplicateId!, saved.get(input.nodeId)!);
        return {
          success: true,
          output: {
            status: 'done',
            nodeId: input.duplicateId,
            missingFiles: [],
            skippedFields: [],
            copiedChildren: 0,
            skippedChildren: 0,
          },
        };
      }
      return { success: true, output: { success: true } };
    }
  );
  type SavedRecord = ReturnType<typeof testRecord>;
  const isRecord = (node: object): node is SavedRecord =>
    (node as SavedRecord).type === 'record';
  // The worker ranks what is saved, so it does not know what is being typed.
  const rank = (input: RankedRecordsQueryInput) =>
    [...saved.values()]
      .filter(isRecord)
      .filter(({ name }) =>
        name.toLowerCase().includes((input.keyword ?? '').toLowerCase())
      )
      .sort(
        buildRecordComparator(
          input.sorts,
          Object.fromEntries(input.fields.map((field) => [field.id, field])),
          input.manualOrder
        )
      )
      .slice(0, input.limit);
  vi.stubGlobal('colanode', {
    executeQuery: async (input: { type: string }) => {
      const { type } = input;
      const answer = query?.(input);
      if (answer !== undefined) return answer;
      if (type === 'record.ranked.list')
        return rank(input as RankedRecordsQueryInput);
      return type === 'node.list'
        ? [...saved.values()].filter((node) => !unread || !isRecord(node))
        : type === 'user.list'
          ? users
          : type === 'creation.capability'
            ? true
            : [];
    },
    executeQueryAndSubscribe: async (_: string, input: { type: string }) => {
      const answer = query?.(input);
      if (answer === undefined) throw new Error('No answer');
      return answer;
    },
    executeMutation: mutate,
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return listener;
    },
    unsubscribe: (listener: (event: unknown) => void) =>
      listeners.delete(listener),
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );

  const nodes = createNodesCollection('user');
  const people = createUsersCollection('user');
  open.push(nodes, people);
  await Promise.all([nodes.preload(), people.preload()]);
  await waitFor(() => expect(nodes.has('db')).toBe(true));

  const LiveDatabase = () => {
    const [live] = useLiveQuery((q) =>
      q.from({ nodes }).where(({ nodes }) => eq(nodes.id, 'db'))
    ).data;
    return (
      <Database database={live as never} role={role}>
        {children}
      </Database>
    );
  };
  const client = new QueryClient();
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <WorkspaceContext.Provider
          value={
            {
              userId: 'user',
              workspaceId: 'workspace',
              accountId: 'account',
              collections: { nodes, users: people },
            } as never
          }
        >
          <DndProvider backend={HTML5Backend}>
            <Outlet />
          </DndProvider>
        </WorkspaceContext.Provider>
      </QueryClientProvider>
    ),
  });
  const workspace = createRoute({
    getParentRoute: () => root,
    path: '/workspace/$userId',
  });
  const node = createRoute({
    getParentRoute: () => workspace,
    path: '$nodeId',
    component: LiveDatabase,
  });
  const modal = createRoute({
    getParentRoute: () => node,
    path: 'modal/$modalNodeId',
  });
  const router = createRouter({
    routeTree: root.addChildren([
      workspace.addChildren([node.addChildren([modal])]),
    ]),
    history: createMemoryHistory({
      initialEntries: ['/workspace/user/db'],
    }),
  });
  const screen = render(<RouterProvider router={router as never} />);
  // The first test of a file also waits for its modules to be ready.
  await waitFor(() => expect(router.state.status).toBe('idle'), {
    timeout: 4000,
  });
  return {
    ...screen,
    nodes,
    mutate,
    saved,
    /** A change that someone else made, arriving from the server. */
    arrive: (id: string, values: object) => {
      const node = {
        ...saved.get(id),
        ...values,
        localRevision: String(++revision),
      };
      saved.set(id, node);
      publish('node.updated', node);
    },
    publish,
    path: () => router.state.location.pathname,
  };
};
