import { HTTPError } from 'ky';
import { expect, it, vi } from 'vitest';

import type { AppService } from '@colanode/client/services/app-service';

import { ServerNoticeMutationHandler } from './server-notice';
import { ServerSyncMutationHandler } from '../servers/server-sync';

const save = (error: unknown) => {
  const sync = vi.fn(async () => true);
  const app = {
    getAccount: () => ({
      client: { patch: () => ({ json: () => Promise.reject(error) }) },
      server: { sync },
    }),
  } as unknown as AppService;
  const result = new ServerNoticeMutationHandler(app).handleMutation({
    type: 'server.notice.change',
    accountId: 'operator',
    message: 'Mine',
    tone: 'info',
    expectedVersion: 0,
  });
  return { result, sync };
};
const answer = (status: number) =>
  new HTTPError(
    Response.json({ code: 'unknown', message: 'Refused' }, { status }),
    new Request('http://localhost'),
    {} as never
  );

it.each([
  ['a conflict', answer(409), 'server_notice_changed'],
  ['a refusal', answer(403), 'api_error'],
  ['a lost connection', new TypeError('Failed to fetch'), 'api_error'],
])('tells %s apart and fetches the notice', async (_, error, code) => {
  const { result, sync } = save(error);
  await expect(result).rejects.toMatchObject({ code });
  expect(sync).toHaveBeenCalledOnce();
});

it('fetches a server again within a minute only when forced', async () => {
  const sync = vi.fn(async () => false);
  const handler = new ServerSyncMutationHandler({
    getServer: () => ({ server: { syncedAt: new Date() }, sync }),
  } as unknown as AppService);
  const input = { type: 'server.sync', domain: 'trial' } as const;
  expect(await handler.handleMutation(input)).toEqual({ success: true });
  expect(sync).not.toHaveBeenCalled();
  expect(await handler.handleMutation({ ...input, force: true })).toEqual({
    success: false,
  });
});
