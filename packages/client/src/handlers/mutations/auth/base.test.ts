import { describe, expect, it } from 'vitest';

import { AuthMutationHandlerBase } from './base';
import { MutationError } from '../../../mutations';
import {
  AccountService,
  SessionApplyError,
} from '../../../services/accounts/account-service';
import { AppService } from '../../../services/app-service';
import { ServerService } from '../../../services/server-service';
import { LoginSuccessOutput } from '@colanode/core';

// Signing in again on an account this device already holds used to fall
// through to creating the account a second time, which breaks on the primary
// key of `accounts`. The failure reached the person as an unexplained error,
// and nothing in the app could clear it. These cover the paths that reach
// that branch.

class TestHandler extends AuthMutationHandlerBase {
  public run(
    login: LoginSuccessOutput,
    server: ServerService,
    generations?: Map<string, number>
  ): Promise<void> {
    return this.handleLoginSuccess(login, server, generations);
  }
}

const login = (id = 'account-1'): LoginSuccessOutput =>
  ({
    type: 'success',
    account: { id, name: 'Test', email: 'test@example.com', avatar: null },
    token: 'new-token',
    deviceId: 'new-device',
    workspaces: [],
  }) as unknown as LoginSuccessOutput;

const server = (domain = 'server.example') =>
  ({ domain }) as unknown as ServerService;

/** Stands in for a row that exists in `accounts` but has no service yet. */
const storedRow = (id: string, domain: string) => ({
  id,
  email: 'test@example.com',
  name: 'Test',
  server: domain,
  token: 'old-token',
  device_id: 'old-device',
  avatar: null,
  created_at: new Date().toISOString(),
  updated_at: null,
  synced_at: null,
});

type AppStub = {
  accounts: Map<string, Partial<AccountService>>;
  stored: ReturnType<typeof storedRow> | undefined;
  inserted: boolean;
  initialized: string[];
};

const buildApp = (stub: AppStub): AppService =>
  ({
    getAccount: (id: string) => stub.accounts.get(id) ?? null,
    getAccounts: () => [...stub.accounts.values()],
    database: {
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            executeTakeFirst: async () => stub.stored,
          }),
        }),
      }),
      transaction: () => ({
        execute: async () => {
          stub.inserted = true;
          throw new Error('UNIQUE constraint failed: accounts.id');
        },
      }),
    },
    initAccount: async (account: { id: string }) => {
      stub.initialized.push(account.id);
      const service = {
        id: account.id,
        token: 'old-token',
        server: { domain: stub.stored?.server },
        sessionGeneration: 0,
        replaceSession: async () => {},
      } as unknown as AccountService;
      stub.accounts.set(account.id, service);
      return service;
    },
  }) as unknown as AppService;

const emptyStub = (): AppStub => ({
  accounts: new Map(),
  stored: undefined,
  inserted: false,
  initialized: [],
});

describe('signing in again on an account this device already has', () => {
  it('updates the existing session instead of creating the account again', async () => {
    const stub = emptyStub();
    let replacedWith: number | undefined = -1;
    stub.accounts.set('account-1', {
      id: 'account-1',
      token: 'old-token',
      server: { domain: 'server.example' } as ServerService,
      sessionGeneration: 3,
      replaceSession: async (_login, generation) => {
        replacedWith = generation;
      },
    } as Partial<AccountService>);

    await new TestHandler(buildApp(stub)).run(
      login(),
      server(),
      new Map([['account-1', 3]])
    );

    expect(stub.inserted).toBe(false);
    expect(replacedWith).toBe(3);
  });

  it('rebuilds the service when the row is saved but was never initialized', async () => {
    const stub = emptyStub();
    stub.stored = storedRow('account-1', 'server.example');

    await new TestHandler(buildApp(stub)).run(login(), server());

    expect(stub.inserted).toBe(false);
    expect(stub.initialized).toEqual(['account-1']);
  });

  it('refuses an account that belongs to another server', async () => {
    const stub = emptyStub();
    stub.accounts.set('account-1', {
      id: 'account-1',
      token: 'old-token',
      server: { domain: 'other.example' } as ServerService,
      sessionGeneration: 0,
      replaceSession: async () => {},
    } as Partial<AccountService>);

    await expect(
      new TestHandler(buildApp(stub)).run(login(), server())
    ).rejects.toThrow(/another server/);
    expect(stub.inserted).toBe(false);
  });

  it('says the device failed to save, not that the server failed', async () => {
    const stub = emptyStub();

    const error = await new TestHandler(buildApp(stub))
      .run(login(), server())
      .catch((caught: unknown) => caught);

    expect(stub.inserted).toBe(true);
    expect(error).toBeInstanceOf(MutationError);
    expect((error as MutationError).message).toMatch(/could not save/);
    expect((error as MutationError).message).not.toMatch(/UNIQUE/);
  });
});

describe('a sign-in that another sign-in overtook', () => {
  const buildAccount = (generation: number, applied = true) => {
    const account = Object.create(AccountService.prototype) as AccountService;
    const writable = account as unknown as Record<string, unknown>;
    writable.account = { id: 'account-1', token: 'old-token' };
    writable.sessionGenerationValue = generation;
    writable.socket = { reconnect: () => {} };
    writable.app = { getWorkspaces: () => [] };
    writable.applySnapshot = async () => applied;
    return account;
  };

  it('is refused when the session moved on while the request was out', async () => {
    await expect(
      buildAccount(4).replaceSession(login(), 3)
    ).rejects.toBeInstanceOf(SessionApplyError);
  });

  it('is refused when the write found the session already changed', async () => {
    await expect(
      buildAccount(3, false).replaceSession(login(), 3)
    ).rejects.toBeInstanceOf(SessionApplyError);
  });

  it('is applied when nothing moved, and counts a new session', async () => {
    const account = buildAccount(3);
    await account.replaceSession(login(), 3);
    expect(account.sessionGeneration).toBe(4);
  });

  it('still requires a signed-out session on the re-authentication path', async () => {
    await expect(
      buildAccount(3).restoreSession(login(), 3)
    ).rejects.toThrow(/original account/);
  });
});
