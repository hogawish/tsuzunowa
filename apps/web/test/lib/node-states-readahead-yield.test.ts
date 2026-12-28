import { expect, it, vi } from 'vitest';

import { AppService } from '@colanode/client/services/app-service';
import type { FileSystem } from '@colanode/client/services/file-system';
import type { KyselyService } from '@colanode/client/services/kysely-service';
import type { PathService } from '@colanode/client/services/path-service';
import { NodeService } from '@colanode/client/services/workspaces/node-service';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import { encodeState } from '@colanode/crdt';

// The scheduler yields through a MessageChannel task. Holding those tasks
// here is what lets the test see whether the loop gave the worker a turn.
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

const drainMicrotasks = () =>
  new Promise<void>((resolve) => setTimeout(resolve, 0));

const buildService = (stateCount: number) => {
  const app = new AppService(
    { type: 'web', platform: 'test' },
    {} as FileSystem,
    { build: () => ({}) } as KyselyService,
    {} as PathService
  );

  const stored: string[] = [];
  const state = encodeState(new Uint8Array([1, 2, 3]));
  const states = Array.from({ length: stateCount }, (_, index) => ({
    id: `node-${index + 1}`,
    revision: String(index + 1),
    state,
  }));

  const workspace = {
    workspaceId: 'workspace',
    fetchesNodeStates: true,
    account: {
      app,
      client: {
        post: () => ({ json: async () => ({ states }) }),
      },
    },
    database: {
      insertInto: () => ({
        values: (rows: { id: string }[]) => ({
          onConflict: () => ({
            // The real driver runs SQLite synchronously and hands back an
            // already-settled promise, so nothing here may await a task.
            execute: () => {
              stored.push(...rows.map(({ id }) => id));
              return Promise.resolve();
            },
          }),
        }),
      }),
    },
  } as unknown as WorkspaceService;

  return { nodes: new NodeService(workspace), stored, states };
};

it('gives the worker a turn while storing a page of node states', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const tasks = mockMessageTasks();
  const { nodes, stored, states } = buildService(100);

  const pending = nodes.fetchNodeStates(
    states.map((item) => item.id),
    true
  );
  await drainMicrotasks();

  // Without a yield the whole page would already be stored.
  expect(stored).toHaveLength(16);
  expect(tasks).toHaveLength(1);

  for (let turn = 0; turn < 10 && tasks.length; turn++) {
    tasks.shift()!();
    await drainMicrotasks();
  }

  expect(stored).toHaveLength(100);
  await expect(pending).resolves.toHaveProperty('size', 100);
});

it('still yields when elapsed time passes the budget before the count does', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  const tasks = mockMessageTasks();
  // Fewer than one write stores, so only the time can end the turn.
  const { nodes, stored, states } = buildService(4);

  void nodes.fetchNodeStates(
    states.map((item) => item.id),
    true
  );
  clock.mockReturnValue(50);
  await drainMicrotasks();

  expect(stored).toHaveLength(4);
  expect(tasks).toHaveLength(1);
});

it('does not make a foreground read wait for turns', async () => {
  vi.spyOn(performance, 'now').mockReturnValue(0);
  const tasks = mockMessageTasks();
  const { nodes, stored, states } = buildService(100);

  // A read that needs the state to carry on asks without the background
  // flag, so it must finish without anything dispatching a task.
  await expect(
    nodes.fetchNodeStates(states.map((item) => item.id))
  ).resolves.toHaveProperty('size', 100);
  expect(stored).toHaveLength(100);
  expect(tasks).toEqual([]);
});
