import { afterEach, expect, it, vi } from 'vitest';

import { NodeUpdateMutationHandler } from '@colanode/client/handlers/mutations/nodes/node-update';
import type { LocalDatabaseViewNode } from '@colanode/client/types';
import {
  databaseViewAttributesSchema,
  type DatabaseViewAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { createNodesCollection } from '@colanode/ui/collections/nodes';

const state = vi.hoisted(() => ({ updateNode: vi.fn() }));
vi.mock(
  '@colanode/client/handlers/mutations/workspace-mutation-handler-base',
  () => ({
    WorkspaceMutationHandlerBase: class {
      getWorkspace() {
        return { nodes: { updateNode: state.updateNode } };
      }
    },
  })
);

afterEach(() => vi.unstubAllGlobals());

const original: DatabaseViewAttributes = {
  type: 'database_view',
  layout: 'table',
  parentId: 'db',
  name: 'Tasks',
  index: 'a0',
  recordIds: ['a', 'b'],
  recordIdsEnabled: true,
};

it('keeps a removed selection removed here, on another device and after a reload', async () => {
  const here = new YDoc();
  here.update(databaseViewAttributesSchema, original);
  // Another device and the server start from the same history.
  const there = new YDoc(here.getState());

  let revision = 1;
  const row = (doc: YDoc) =>
    ({
      ...doc.getObject<DatabaseViewAttributes>(),
      id: 'view',
      rootId: 'space',
      createdAt: '2026-01-01',
      createdBy: 'user',
      updatedAt: null,
      updatedBy: null,
      localRevision: String(revision),
      serverRevision: '1',
    }) as LocalDatabaseViewNode;

  const listeners = new Set<(event: unknown) => void>();
  const publish = (node: LocalDatabaseViewNode) =>
    listeners.forEach((listener) =>
      listener({ type: 'node.updated', workspace: { userId: 'user' }, node })
    );
  const updates: Uint8Array[] = [];
  state.updateNode.mockImplementation(async (_id, change) => {
    const update = here.update(
      databaseViewAttributesSchema,
      change(here.getObject<DatabaseViewAttributes>())
    );
    if (update) updates.push(update);
    revision++;
    publish(row(here));
    return 'success';
  });
  const handler = new NodeUpdateMutationHandler(
    {} as ConstructorParameters<typeof NodeUpdateMutationHandler>[0]
  );
  vi.stubGlobal('colanode', {
    executeQuery: async () => [row(here)],
    // The worker boundary clones what it is given.
    executeMutation: async (
      input: Parameters<typeof handler.handleMutation>[0]
    ) => ({
      success: true,
      output: await handler.handleMutation(structuredClone(input)),
    }),
  });
  vi.stubGlobal('eventBus', {
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return 'subscription';
    },
    unsubscribe: () => {},
  });

  const nodes = createNodesCollection('user');
  await nodes.preload();
  expect(nodes.get('view')).toMatchObject({ recordIds: ['a', 'b'] });

  const transaction = nodes.update('view', (draft) => {
    if (draft.type !== 'database_view') return;
    draft.recordIds = undefined;
    draft.recordIdsEnabled = undefined;
  });
  await transaction.isPersisted.promise;

  const { recordIds: _ids, recordIdsEnabled: _enabled, ...rest } = original;
  const saved = nodes.get('view') as LocalDatabaseViewNode;
  expect(saved.recordIds).toBeUndefined();
  expect(saved.recordIdsEnabled).toBeUndefined();
  expect(here.getObject()).toEqual(rest);

  // The other device renames the view before it hears of the removal.
  const rename = there.update(databaseViewAttributesSchema, {
    ...original,
    name: 'Renamed',
  })!;
  updates.forEach((update) => there.applyUpdate(update));
  here.applyUpdate(rename);
  for (const doc of [here, there, new YDoc(there.getState())])
    expect(doc.getObject()).toEqual({ ...rest, name: 'Renamed' });

  // What arrives from the other device does not bring the rows back either.
  revision++;
  publish(row(there));
  // It follows closely on the last change, so it is shown a moment later.
  await vi.waitFor(() =>
    expect((nodes.get('view') as LocalDatabaseViewNode).name).toBe('Renamed')
  );
  const received = nodes.get('view') as LocalDatabaseViewNode;
  expect('recordIds' in received).toBe(false);
});
