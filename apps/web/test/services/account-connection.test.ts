// Added in the Tsuzunowa fork.
import { expect, it, vi } from 'vitest';

import { eventBus } from '@colanode/client/lib/event-bus';
import { AccountService } from '@colanode/client/services/accounts/account-service';

vi.mock('@colanode/client/services/accounts/account-socket', () => ({
  AccountSocket: class {
    dispose() {}
  },
}));

it('asks for the current roles each time the connection opens', () => {
  const triggerJobSchedule = vi.fn();
  const service = new AccountService(
    { id: 'account', token: 'test' } as never,
    { domain: 'server.example.test', httpBaseUrl: '' } as never,
    { client: { extend: () => ({}) }, jobs: { triggerJobSchedule } } as never
  );
  eventBus.publish({
    type: 'account.connection.opened',
    accountId: 'someone-else',
  });
  expect(triggerJobSchedule).not.toHaveBeenCalled();
  eventBus.publish({ type: 'account.connection.opened', accountId: 'account' });
  eventBus.publish({ type: 'account.connection.opened', accountId: 'account' });
  expect(triggerJobSchedule.mock.calls).toEqual([
    ['account.sync.account'],
    ['account.sync.account'],
  ]);
  service.dispose();
});
