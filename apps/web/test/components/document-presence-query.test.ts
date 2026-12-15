import { expect, it, vi } from 'vitest';

import {
  ConnectionQueryHandler,
  DocumentPresenceQueryHandler,
} from '@colanode/client/handlers/queries/documents/document-presence';

const setup = () => {
  const get = vi.fn();
  const account = {
    id: 'current',
    socket: { isConnected: () => true },
    client: { get },
  };
  const app = {
    getWorkspace: () => ({ workspaceId: 'workspace', account }),
  } as never;
  return {
    get,
    connection: new ConnectionQueryHandler(app),
    presence: new DocumentPresenceQueryHandler(app),
  };
};

it('uses the current account socket and ignores another account closing', async () => {
  const { connection } = setup();
  const input = { type: 'workspace.connection', userId: 'user' } as const;
  expect(await connection.handleQuery(input)).toBe(true);
  const close = (accountId: string) =>
    connection.checkForChanges(
      { type: 'account.connection.closed', accountId } as never,
      input,
      true
    );
  expect(await close('other')).toEqual({ hasChanges: false });
  expect(await close('current')).toEqual({ hasChanges: true, result: false });
});

it.each([
  [200, { revision: null }, { revision: null }],
  [200, { revision: '9007199254740993' }, { revision: '9007199254740993' }],
  [200, { revision: '' }, 'unavailable'],
  [200, {}, 'unavailable'],
  [404, { message: 'Route not found' }, 'unavailable'],
  [404, { code: 'not_found' }, 'denied'],
  [401, {}, 'unavailable'],
  [403, {}, 'denied'],
  [500, { revision: null }, 'unavailable'],
] as const)(
  'validates presence response %i %j',
  async (status, data, expected) => {
    const { get, presence } = setup();
    get.mockResolvedValue({ status, json: async () => data });
    expect(
      await presence.handleQuery({
        type: 'document.presence',
        userId: 'user',
        documentId: 'page',
      })
    ).toEqual(expected);
    expect(get).toHaveBeenCalledWith(
      'v1/workspaces/workspace/bodies/page/presence',
      expect.objectContaining({ retry: 0, timeout: 10000 })
    );
  }
);
