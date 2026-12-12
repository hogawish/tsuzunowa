import { expect, it, vi } from 'vitest';

import { Mediator } from '@colanode/client/handlers/mediator';
import { eventBus } from '@colanode/client/lib/event-bus';
import type { AppService } from '@colanode/client/services/app-service';
import type { LocalPageNode } from '@colanode/client/types';

it('continues draining after a failed query and refreshes stale subscriptions', async () => {
  const workspace = {
    userId: 'editor',
    workspaceId: 'ws',
    accountId: 'account',
  };
  const updates = new Map<
    string,
    { id: string; revision: string; state: Uint8Array }
  >();
  let brokenReads = 0;
  const selectFrom = vi.fn(() => ({
    selectAll: () => ({
      where: (_column: string, _operator: string, id: string) => ({
        executeTakeFirst: async () => {
          if (id === 'broken' && brokenReads > 0) {
            brokenReads--;
            throw new Error('Synthetic read failure');
          }
          return updates.get(id);
        },
      }),
    }),
  }));
  const app = {
    getWorkspace: () => ({
      database: { selectFrom },
      synchronizer: {
        openDocument: async () => {},
        closeDocument: async () => {},
      },
    }),
  } as unknown as AppService;
  const subscribe = vi.spyOn(eventBus, 'subscribe');
  const mediator = new Mediator(app);
  const mediatorSubscription = subscribe.mock.results[0]!.value as string;
  subscribe.mockRestore();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const received = vi.fn();
  const resultSubscription = eventBus.subscribe((event) => {
    if (event.type === 'query.result.updated') received(event.id, event.result);
  });
  const announce = (id: string) =>
    eventBus.publish({
      type: 'node.created',
      workspace,
      node: { id, type: 'page' } as LocalPageNode,
    });
  try {
    for (const id of ['broken', 'healthy']) {
      expect(
        await mediator.executeQueryAndSubscribe(id, 'tab', {
          type: 'document.state.get',
          userId: workspace.userId,
          documentId: id,
        })
      ).toBeNull();
    }
    for (const id of ['broken', 'healthy']) {
      updates.set(id, { id, revision: '1', state: new Uint8Array([1]) });
    }
    brokenReads = 2;
    announce('broken');
    // Queue an unrelated event before the first change check settles.
    announce('healthy');
    await vi.waitFor(() => {
      for (const id of ['healthy', 'broken']) {
        expect(received).toHaveBeenCalledWith(
          id,
          expect.objectContaining({ id, revision: '1' })
        );
      }
    });
    expect(received).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(selectFrom).toHaveBeenCalledTimes(6);
    expect(mediator).toMatchObject({
      eventsQueue: [],
      isProcessingEvents: false,
    });
  } finally {
    mediator.clearSubscriptions();
    eventBus.unsubscribe(resultSubscription);
    eventBus.unsubscribe(mediatorSubscription);
    warn.mockRestore();
  }
});
