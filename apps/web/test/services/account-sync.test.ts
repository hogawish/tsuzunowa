import { expect, it, vi } from 'vitest';

import { PageInvitationAcceptHandler } from '@colanode/client/handlers/mutations/accounts/page-invitation-accept';
import { PageShareMutationHandler } from '@colanode/client/handlers/mutations/nodes/page-share';
import { SharedPagesListQueryHandler } from '@colanode/client/handlers/queries/nodes/shared-pages-list';
import { eventBus } from '@colanode/client/lib/event-bus';
import { mapAccount } from '@colanode/client/lib/mappers';
import { AccountService } from '@colanode/client/services/accounts/account-service';
import { AccountSessions } from '@colanode/client/services/accounts/account-sessions';
import type { AppService } from '@colanode/client/services/app-service';
import type { ServerService } from '@colanode/client/services/server-service';
import { type LoginSuccessOutput, WorkspaceStatus } from '@colanode/core';

vi.mock('@colanode/client/services/accounts/account-socket', () => ({
  AccountSocket: class {
    checkConnection() {}
  },
}));

it.each([
  [false, 'workspace.created'],
  [true, 'workspace.updated'],
] as const)(
  'opens the shared page after inviting a guest (workspace already stored: %s)',
  async (stored, eventType) => {
    const account = {
      id: 'guest-account',
      name: 'Guest',
      email: 'guest@example.test',
      avatar: null,
      device_id: 'device',
      token: 'test',
      server: 'server.example.test',
      created_at: '2026-01-01T00:00:00.000Z',
      synced_at: null,
      updated_at: null,
    };
    const workspace = {
      account_id: account.id,
      workspace_id: 'shared-workspace',
      user_id: 'guest-user',
      name: 'Shared workspace',
      role: 'guest',
      status: 1,
    };
    const rowQuery = (row: unknown) => ({
      returningAll: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      values: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(row),
    });
    const trx = {
      updateTable: (table: string) =>
        rowQuery(table === 'accounts' ? account : workspace),
      insertInto: () => rowQuery(workspace),
      selectFrom: () => ({
        selectAll: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        execute: vi.fn().mockResolvedValue(stored ? [workspace] : []),
      }),
    };
    const order: string[] = [];
    const page = {
      name: 'Shared original',
      content: null,
      revision: null,
      canEdit: false,
      pages: [],
      files: [],
    };
    const accepted = { workspaceId: workspace.workspace_id, pageId: 'page-id' };
    let service: AccountService;
    let initialized = false;
    const app = {
      accountSessions: new AccountSessions(),
      client: {
        extend: () => ({
          post: (url: string) => ({
            json: async () =>
              url.endsWith('/page-invitations/accept')
                ? accepted
                : {
                    account,
                    workspaces: [
                      {
                        id: workspace.workspace_id,
                        name: workspace.name,
                        status: workspace.status,
                        user: { id: workspace.user_id, role: workspace.role },
                      },
                    ],
                  },
          }),
          get: (url: string) => ({
            json: async () => {
              expect(initialized).toBe(true);
              return url.endsWith('/mine')
                ? { pages: [{ id: accepted.pageId, name: page.name }] }
                : page;
            },
          }),
        }),
      },
      getAccount: () => service,
      getWorkspace: (id: string) =>
        initialized && id === workspace.user_id
          ? {
              workspaceId: workspace.workspace_id,
              status: workspace.status,
              account: service,
              updateWorkspace: vi.fn(),
            }
          : undefined,
      database: {
        transaction: () => ({
          execute: (run: (tx: typeof trx) => unknown) => run(trx),
        }),
      },
      initWorkspace: vi.fn(async () => {
        initialized = true;
        order.push('initialize');
      }),
    } as unknown as AppService;
    const publish = vi
      .spyOn(eventBus, 'publish')
      .mockImplementation((event) => {
        if (event.type === eventType) order.push(eventType);
      });

    try {
      service = new AccountService(
        mapAccount(account),
        {
          domain: account.server,
          httpBaseUrl: `https://${account.server}`,
          isAvailable: true,
        } as ServerService,
        app
      );
      await expect(
        new PageInvitationAcceptHandler(app).handleMutation({
          type: 'page.invitation.accept',
          accountId: account.id,
          token: 'synthetic-token',
          server: account.server,
        })
      ).resolves.toEqual(accepted);
      await expect(
        new PageShareMutationHandler(app).handleMutation({
          type: 'page.share',
          action: 'read',
          userId: workspace.user_id,
          pageId: accepted.pageId,
        })
      ).resolves.toEqual({ action: 'read', page });
      await expect(
        new SharedPagesListQueryHandler(app).handleQuery({
          type: 'shared.pages.list',
          userId: workspace.user_id,
        })
      ).resolves.toEqual([{ id: accepted.pageId, name: page.name }]);

      expect(app.initWorkspace).toHaveBeenCalledWith(workspace);
      expect(order).toEqual(['initialize', eventType]);
    } finally {
      publish.mockRestore();
    }
  }
);

it.each([true, false])(
  'removes the local data of a workspace the person has left (open: %s)',
  async (open) => {
    const account = {
      id: 'member-account',
      name: 'Member',
      email: 'member@example.test',
      avatar: null,
      device_id: 'device',
      token: 'test',
      server: 'server.example.test',
      created_at: '2026-01-01T00:00:00.000Z',
      synced_at: null,
      updated_at: null,
    };
    const left = {
      account_id: account.id,
      workspace_id: 'left-workspace',
      user_id: 'left-user',
      name: 'Left workspace',
      role: 'collaborator',
      status: 1,
    };
    let rows = [left];
    const query = (result: () => unknown[]) => {
      const builder: Record<string, unknown> = {
        execute: async () => result(),
        executeTakeFirst: async () => result()[0],
      };
      for (const step of ['set', 'where', 'returningAll', 'selectAll'])
        builder[step] = () => builder;
      return builder;
    };
    const dropRow = () => {
      rows = [];
      return [];
    };
    const db = {
      updateTable: () => query(() => [account]),
      selectFrom: () => query(() => rows),
      deleteFrom: (table: string) =>
        query(table === 'workspaces' ? dropRow : () => []),
    };
    const deleteFiles = vi.fn(async () => undefined);
    // The first attempt fails, as when another tab still holds the file.
    const deleteDatabase = vi
      .fn(async () => undefined)
      .mockRejectedValueOnce(new Error('in use'));
    const removed = async () => {
      await deleteDatabase();
      await deleteFiles();
      dropRow();
    };
    const openWorkspace = { userId: left.user_id, delete: vi.fn(removed) };
    let service: AccountService;
    const app = {
      accountSessions: new AccountSessions(),
      client: {
        extend: () => ({
          post: () => ({ json: async () => ({ account, workspaces: [] }) }),
        }),
      },
      getAccount: () => service,
      getWorkspace: () => (open ? openWorkspace : null),
      database: {
        ...db,
        transaction: () => ({
          execute: (run: (tx: typeof db) => unknown) => run(db),
        }),
      },
      kysely: { delete: deleteDatabase },
      fs: { delete: deleteFiles },
      path: { workspaceDatabase: () => 'db', workspace: () => 'files' },
      jobs: { removeJobSchedule: vi.fn(async () => undefined) },
    } as unknown as AppService;
    const publish = vi
      .spyOn(eventBus, 'publish')
      .mockImplementation(() => undefined);

    try {
      service = new AccountService(
        mapAccount(account),
        { domain: account.server, isAvailable: true } as ServerService,
        app
      );
      await service.sync();
      expect(rows).toEqual([left]);
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'workspace.deleted' })
      );

      await service.sync();
      expect(rows).toEqual([]);
      expect(deleteDatabase).toHaveBeenCalledTimes(2);
      expect(deleteFiles).toHaveBeenCalledTimes(1);
      if (open) expect(openWorkspace.delete).toHaveBeenCalledWith(true);
    } finally {
      publish.mockRestore();
    }
  }
);

it.each([
  ['a sync that names it', { moving: ['mover'] }, false, true],
  ['a sync that does not', {}, false, false],
  ['a new sign-in', {}, true, true],
])(
  'keeps a workspace that is still being moved in after %s',
  async (_name, answer, signsIn, stays) => {
    const account = {
      id: 'account',
      name: 'Mover',
      email: 'mover@example.test',
      avatar: null,
      device_id: 'device',
      token: 'test',
      server: 'server.example.test',
      created_at: '2026-01-01T00:00:00.000Z',
      synced_at: null,
      updated_at: null,
    };
    const row = {
      account_id: account.id,
      workspace_id: 'moving-workspace',
      user_id: 'mover',
      name: 'My notes',
      role: 'owner',
      status: WorkspaceStatus.Moving,
    };
    const query = (result: unknown[]) => {
      const builder: Record<string, unknown> = {
        execute: async () => result,
        executeTakeFirst: async () => result[0],
      };
      for (const step of ['set', 'where', 'returningAll', 'selectAll'])
        builder[step] = () => builder;
      return builder;
    };
    const db = {
      updateTable: () => query([account]),
      selectFrom: () => query([row]),
    };
    const remove = vi.fn(async () => undefined);
    let service: AccountService;
    const response = { account, workspaces: [], ...answer };
    const app = {
      accountSessions: new AccountSessions(),
      client: {
        extend: () => ({ post: () => ({ json: async () => response }) }),
      },
      getAccount: () => service,
      getWorkspace: () => ({ userId: row.user_id, delete: remove }),
      getWorkspaces: () => [],
      database: {
        ...db,
        transaction: () => ({
          execute: (run: (tx: typeof db) => unknown) => run(db),
        }),
      },
    } as unknown as AppService;
    const publish = vi
      .spyOn(eventBus, 'publish')
      .mockImplementation(() => undefined);
    try {
      service = new AccountService(
        mapAccount(account),
        { domain: account.server, isAvailable: true } as ServerService,
        app
      );
      if (signsIn) {
        Object.assign(service, { socket: { reconnect: vi.fn() } });
        await service.replaceSession(
          {
            ...response,
            type: 'success',
            token: 'new',
            deviceId: 'device',
          } as unknown as LoginSuccessOutput,
          app.accountSessions.capture()
        );
      } else await service.sync();
      expect(remove).toHaveBeenCalledTimes(stays ? 0 : 1);
    } finally {
      publish.mockRestore();
    }
  }
);
