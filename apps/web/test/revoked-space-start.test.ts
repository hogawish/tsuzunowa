import { expect, it, vi } from 'vitest';

import { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';

vi.mock('@colanode/client/lib/older-edits', () => ({
  renewOlderEdits: async () => undefined,
}));

it('finishes earlier removals before it starts to receive changes', async () => {
  const order: string[] = [];
  const step = (name: string) => async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    order.push(name);
  };
  const service = Object.assign(Object.create(WorkspaceService.prototype), {
    migrate: step('migrate'),
    applyRole: step('role'),
    pruneNodeStates: step('prune'),
    workspace: { userId: 'member' },
    account: { app: { jobs: { upsertJobSchedule: step('schedule') } } },
    collaborations: {
      init: step('access'),
      finishRevocations: step('removals'),
    },
    keptValues: { init: async () => {} },
    archives: { init: step('archives') },
    synchronizer: { init: step('sync') },
    radar: { init: step('radar') },
    files: { init: step('files') },
  });
  Object.defineProperty(service, 'readOnDemand', { value: false });
  await service.init();
  expect(order).toContain('removals');
  expect(order.indexOf('removals')).toBeLessThan(order.indexOf('sync'));
});
