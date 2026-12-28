import { expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import { AppService } from '@colanode/client/services/app-service';
import type { FileSystem } from '@colanode/client/services/file-system';
import type { KyselyService } from '@colanode/client/services/kysely-service';
import type { PathService } from '@colanode/client/services/path-service';
import { SyncScheduler } from '@colanode/client/services/sync-scheduler';
import { SyncService } from '@colanode/client/services/workspaces/sync-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import type {
  SyncDocumentUpdateData,
  SynchronizerInputMessage,
} from '@colanode/core';

function mockMessageTasks() {
  const tasks: (() => void)[] = [];
  vi.stubGlobal(
    'MessageChannel',
    class {
      private receive?: () => void;
      port1 = {
        addEventListener: (_type: string, callback: () => void) => {
          this.receive = callback;
        },
        start: () => {},
        close: () => {},
      };
      port2 = {
        postMessage: () => tasks.push(() => this.receive?.()),
        close: () => {},
      };
    }
  );
  return tasks;
}

// Let the processor and cursor-save Promise chains drain. Message tasks stay
// in the controlled queue until the test explicitly dispatches them.
const drainMicrotasks = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

it.each(['document.updates', 'node.updates'] as const)(
  'serves a cached query in another workspace during a 100-item %s batch and persists the cursor',
  async (inputType) => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
    const tasks = mockMessageTasks();
    const subscriptions = vi.spyOn(eventBus, 'subscribe');
    const app = new AppService(
      { type: 'web', platform: 'test' },
      {} as FileSystem,
      { build: () => ({}) } as KyselyService,
      {} as PathService
    );
    const body = {
      id: 'cached-doc',
      content: '{"blocks":[]}',
      server_revision: '5',
    };
    let releaseQuery!: () => void;
    const heldQuery = new Promise<void>((resolve) => {
      releaseQuery = resolve;
    });
    const readBody = vi
      .fn(async () => body)
      .mockImplementationOnce(async () => body)
      .mockImplementationOnce(async () => {
        await heldQuery;
        return body;
      });
    const smallWorkspace = {
      database: {
        selectFrom: () => ({
          selectAll: () => ({ where: () => ({ executeTakeFirst: readBody }) }),
        }),
      },
    } as unknown as WorkspaceService;
    vi.spyOn(app, 'getWorkspace').mockImplementation((userId) =>
      userId === 'small-user' ? smallWorkspace : null
    );

    const applied: string[] = [];
    const savedCursors: string[] = [];
    const storedCursors = new Map<string, string>();
    const applyUpdate = async (
      data: Pick<SyncDocumentUpdateData, 'revision'>
    ) => {
      await Promise.resolve();
      applied.push(data.revision);
    };
    const send = vi.fn((_message: SynchronizerInputMessage) => true);
    const noop = async () => {};
    const largeWorkspace = {
      userId: 'large-user',
      workspaceId: 'large-workspace',
      syncOpenDocuments: false,
      account: {
        app,
        id: 'account',
        socket: { isConnected: () => true, send },
        server: {
          server: {
            state: { lastCheckedSuccessfullyAt: new Date() },
            attributes: {},
          },
        },
      },
      database: {
        selectFrom: () => ({
          select: () => ({
            where: (_column: string, _op: string, key: string) => ({
              executeTakeFirst: async () => {
                const value = storedCursors.get(key);
                return value === undefined ? undefined : { value };
              },
            }),
          }),
        }),
        insertInto: () => ({
          values: ({ key, value }: { key: string; value: string }) => ({
            onConflict: () => ({
              execute: async () => {
                storedCursors.set(key, value);
                savedCursors.push(value);
              },
            }),
          }),
        }),
      },
      users: { syncServerUser: noop, lacksContactDetails: async () => false },
      collaborations: {
        syncServerCollaboration: noop,
        getCollaboration: () => ({ node_id: 'root' }),
        getActiveCollaborations: () => [{ node_id: 'root' }],
      },
      nodes: {
        syncServerNodeUpdate: applyUpdate,
        syncServerNodeDelete: noop,
        trySyncServerNodeCreateBatch: async () => 0,
        trySyncServerNodeUpdateBatch: async () => 0,
        restoreMissedDeletions: noop,
      },
      nodeInteractions: { syncServerNodeInteraction: noop },
      nodeReactions: { syncServerNodeReaction: noop },
      documents: { syncServerDocumentUpdate: applyUpdate },
    } as unknown as WorkspaceService;
    const service = new SyncService(largeWorkspace);
    try {
      await service.init();
      const request = send.mock.calls
        .map(([message]) => message)
        .find((message) => message.input.type === inputType)!;
      const revisions = Array.from({ length: 100 }, (_, i) => String(i + 1));
      const query = {
        type: 'document.get',
        documentId: 'cached-doc',
        userId: 'small-user',
      } as const;

      const foreground = new Promise((resolve) => {
        tasks.push(() => resolve(app.mediator.executeQuery(query)));
      });
      eventBus.publish({
        type: 'account.connection.message.received',
        accountId: 'account',
        message: {
          id: request.id,
          type: 'synchronizer.output',
          userId: request.userId,
          items: revisions.map((revision) => ({
            cursor: revision,
            data: {
              id: `update-${revision}`,
              documentId: `document-${revision}`,
              nodeId: `node-${revision}`,
              rootId: 'root',
              workspaceId: 'large-workspace',
              revision,
              data: '',
              createdBy: 'large-user',
              createdAt: '2026-12-11T00:00:00.000Z',
              mergedUpdates: null,
            },
          })),
        },
      });
      await drainMicrotasks();
      expect(applied).toHaveLength(16);
      tasks.shift()!();
      await expect(foreground).resolves.toMatchObject({
        id: 'cached-doc',
        content: { blocks: [] },
      });
      expect(applied).toHaveLength(16);
      expect(savedCursors).toEqual([]);
      const pendingQuery = app.mediator.executeQuery(query);
      expect(readBody).toHaveBeenCalledTimes(2);

      for (let slice = 1; slice <= 6; slice++) {
        expect(tasks).toHaveLength(1);
        tasks.shift()!();
        await drainMicrotasks();
      }
      expect(applied).toEqual(revisions);
      expect(savedCursors).toEqual(['100']);
      expect(send.mock.lastCall?.[0]).toMatchObject({
        id: request.id,
        cursor: '100',
      });
      expect(tasks).toEqual([]);

      releaseQuery();
      await expect(pendingQuery).resolves.toMatchObject({ id: 'cached-doc' });
    } finally {
      releaseQuery();
      service.destroy();
      for (const result of subscriptions.mock.results) {
        if (result.type === 'return') {
          eventBus.unsubscribe(result.value);
        }
      }
    }
  }
);

it('yields on elapsed time and shares the same continuation with other streams', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const tasks = mockMessageTasks();
  const scheduler = new SyncScheduler();
  expect(scheduler.afterUpdate()).toBeUndefined();

  clock.mockReturnValue(8);
  const pending = scheduler.afterUpdate();
  expect(pending).toBeInstanceOf(Promise);
  expect(scheduler.afterUpdate()).toBe(pending);
  expect(tasks).toHaveLength(1);

  tasks.shift()!();
  await pending;
  expect(scheduler.afterUpdate()).toBeUndefined();
  expect(tasks).toEqual([]);
});
