import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import ky from 'ky';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  AccountStatus,
  ApiErrorCode,
  generateId,
  IdType,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectAccount } from '@colanode/server/data/schema';
import {
  resumeAccount,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { buildLoginSuccessOutput } from '@colanode/server/lib/accounts';
import { withAgentKey } from '@colanode/server/lib/agent-keys';
import { config } from '@colanode/server/lib/config';
import { saveOtp } from '@colanode/server/lib/otps';
import { jobService } from '@colanode/server/services/job-service';
import { socketService } from '@colanode/server/services/socket-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const accountsUrl = '/client/v1/accounts/server-administration/accounts';
const client = {
  ip: '127.0.0.1',
  platform: 'test',
  version: 'test',
  type: 'web',
} as const;
const oldOperators = config.administration.operatorAccountIds;
const oldMode = config.account.verificationType;
const oldGoogle = config.account.google;

let operator: SelectAccount;
let headers: Record<string, string>;

const auth = async (accountId: string) =>
  buildAuthHeader((await createDevice({ accountId })).token);
const call = (
  as: Record<string, string>,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  url: string,
  payload?: object
) =>
  app.inject({ headers: as, method, url, payload, remoteAddress: '127.0.0.9' });
const suspend = (accountId: string, payload: object = {}, as = headers) =>
  call(as, 'POST', `${accountsUrl}/${accountId}/suspend`, payload);
const resume = (accountId: string, as = headers) =>
  call(as, 'POST', `${accountsUrl}/${accountId}/resume`, {});
// One address may only try to sign in so many times in a while.
let attempts = 0;
const post = (path: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/client/v1/auth/${path}`,
    payload,
    remoteAddress: `127.9.${Math.floor(++attempts / 250)}.${(attempts % 250) + 1}`,
  });
const login = (email: string, password = 'password123') =>
  post('email/login', { email, password });
const readAccount = (id: string) =>
  database
    .selectFrom('accounts')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
const devicesOf = async (accountId: string) =>
  (
    await database
      .selectFrom('devices')
      .select('id')
      .where('account_id', '=', accountId)
      .execute()
  ).length;
const otpFor = async (accountId: string) => {
  const id = generateId(IdType.OtpCode);
  await saveOtp(id, {
    id,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    otp: '123456',
    attributes: { accountId, attempts: 0 },
  });
  return id;
};

class TestSocket extends EventEmitter {
  public readonly readyState = WebSocket.OPEN;
  public readonly pause = vi.fn();
  public readonly resume = vi.fn();
  public readonly close = vi.fn();
  public readonly send = vi.fn();
}

beforeEach(async () => {
  operator = await createAccount({ name: 'Operator' });
  headers = await auth(operator.id);
  config.administration.operatorAccountIds = [operator.id];
  config.account.verificationType = 'automatic';
});
afterEach(() => {
  vi.restoreAllMocks();
  config.administration.operatorAccountIds = oldOperators;
  config.account.verificationType = oldMode;
  config.account.google = oldGoogle;
});
afterAll(() => app.close());

it('lets only an active server operator list, suspend and resume accounts', async () => {
  const target = await createAccount();
  const owner = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  const ownerHeaders = await auth(owner.id);

  for (const response of [
    await call(ownerHeaders, 'POST', `${accountsUrl}/search`, {}),
    await suspend(target.id, {}, ownerHeaders),
    await resume(target.id, ownerHeaders),
  ])
    expect(response.statusCode).toBe(403);
  expect((await readAccount(target.id)).status).toBe(AccountStatus.Active);

  expect((await suspend(target.id)).statusCode).toBe(200);
  const found = await call(headers, 'POST', `${accountsUrl}/search`, {
    search: target.email.toUpperCase(),
    suspended: true,
  });
  expect(found.json().items).toEqual([
    expect.objectContaining({
      id: target.id,
      status: AccountStatus.Suspended,
      suspendedBy: 'Operator',
      suspendedAt: expect.any(String),
      isSelf: false,
      isOperator: false,
    }),
  ]);
  // A percent sign is text to look for, not a wildcard.
  expect(
    (
      await call(headers, 'POST', `${accountsUrl}/search`, { search: '%' })
    ).json().items
  ).toEqual([]);
  expect((await resume(target.id, ownerHeaders)).statusCode).toBe(403);
  expect((await resume(target.id)).statusCode).toBe(200);
  expect((await resume(target.id)).statusCode).toBe(409);
  expect((await suspend(generateId(IdType.Account))).statusCode).toBe(404);
});

it.each(['automatic', 'email', 'manual'] as const)(
  'refuses every way to sign in to a suspended account in %s mode',
  async (mode) => {
    config.account.verificationType = mode;
    config.account.google = {
      enabled: true,
      clientId: 'dummy-client',
      clientSecret: 'dummy-secret',
    };
    const addJob = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
    const target = await createAccount();
    const resetCode = await otpFor(target.id);
    const verifyCode = await otpFor(target.id);
    expect((await suspend(target.id)).statusCode).toBe(200);
    const before = await readAccount(target.id);

    const password = await login(target.email);
    expect(password.statusCode).toBe(400);
    expect(password.json().code).toBe(ApiErrorCode.AccountSuspended);
    // Without the password, the answer does not say that it is suspended.
    const wrong = await login(target.email, 'not-the-password');
    expect(wrong.json().code).toBe(ApiErrorCode.EmailOrPasswordIncorrect);

    vi.spyOn(ky, 'post').mockReturnValue({
      json: async () => ({ access_token: 'synthetic-google-token' }),
    } as never);
    vi.spyOn(ky, 'get').mockReturnValue({
      json: async () => ({
        id: 'google-' + target.id,
        email: target.email,
        name: 'Google Name',
        verified_email: true,
      }),
    } as never);
    const google = await post('google/login', { code: 'test-code' });
    expect(google.statusCode).toBe(400);
    expect(google.json().code).toBe(ApiErrorCode.AccountSuspended);

    expect(
      (await post('email/password-reset/init', { email: target.email }))
        .statusCode
    ).toBe(200);
    expect(addJob).not.toHaveBeenCalled();
    expect(
      (
        await post('email/password-reset/complete', {
          id: resetCode,
          otp: '123456',
          password: 'AnotherPass123!',
        })
      ).statusCode
    ).toBe(400);
    expect(
      (await post('email/verify', { id: verifyCode, otp: '123456' })).statusCode
    ).toBe(400);
    expect(
      (
        await post('email/register', {
          email: target.email,
          name: 'Again',
          password: 'AnotherPass123!',
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await call(
          headers,
          'POST',
          `/client/v1/accounts/server-administration/account-approvals/${target.id}/approve`
        )
      ).statusCode
    ).toBe(409);

    expect(await readAccount(target.id)).toEqual(before);
    expect(await devicesOf(target.id)).toBe(0);
    expect((await resume(target.id)).statusCode).toBe(200);
    expect((await login(target.email)).statusCode).toBe(200);
  }
);

it('returns an account to the state it had before', async () => {
  for (const status of [AccountStatus.Pending, AccountStatus.Unverified]) {
    const target = await createAccount({ status });
    expect((await suspend(target.id)).statusCode).toBe(200);
    expect(
      (
        await post('email/register', {
          email: target.email,
          name: 'New',
          password: 'AnotherPass123!',
        })
      ).statusCode
    ).toBe(400);
    expect((await readAccount(target.id)).status).toBe(AccountStatus.Suspended);
    expect((await resume(target.id)).statusCode).toBe(200);
    expect((await readAccount(target.id)).status).toBe(status);
  }
});

it('ends sessions, connections, tickets, keys and Notion work, and does not return them', async () => {
  const target = await createAccount();
  const other = await createAccount();
  const workspace = await createWorkspace({ createdBy: other.id });
  await createUser({
    workspaceId: workspace.id,
    account: other,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId: workspace.id,
    account: target,
    role: 'admin',
  });
  const place = { workspaceId: workspace.id, userId: member.id };
  const spaceId = await createSpaceNode(place);
  const pageId = await createPageNode({
    ...place,
    parentId: spaceId,
    rootId: spaceId,
  });
  const { device, token } = await createDevice({ accountId: target.id });
  const session = buildAuthHeader(token);
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();

  const issued = await call(session, 'POST', '/client/v1/accounts/agent-keys', {
    workspaceId: workspace.id,
    name: 'key',
    scopes: { [spaceId]: 'read' },
    expiresAt,
  });
  expect(issued.statusCode).toBe(201);
  const managed = await call(
    session,
    'POST',
    '/client/v1/accounts/agent-management-keys',
    { workspaceId: workspace.id, name: 'manager', expiresAt }
  );
  expect(managed.statusCode).toBe(201);
  await database
    .insertInto('agent_membership_delegations')
    .values({
      account_id: target.id,
      workspace_id: workspace.id,
      enabled: true,
      grant_id: randomUUID(),
      membership_version: 0,
      changed_by: operator.id,
      changed_at: new Date(),
    })
    .execute();
  const useKey = async () =>
    (
      await call(
        buildAuthHeader(issued.json().token),
        'GET',
        `/agent/v1/workspaces/${workspace.id}/nodes/${pageId}`
      )
    ).statusCode;
  const useManager = async () =>
    (
      await call(
        buildAuthHeader(managed.json().token),
        'GET',
        `/agent/v1/administration/workspaces/${workspace.id}/keys`
      )
    ).statusCode;
  expect(await useKey()).toBe(200);
  expect(await useManager()).toBe(200);

  // Work that runs on the server in this person's name.
  const connectionId = generateId(IdType.Node);
  await database
    .insertInto('notion_connections')
    .values({
      id: connectionId,
      workspace_id: workspace.id,
      name: 'connection',
      secret: 'synthetic',
      enabled: true,
    })
    .execute();
  const run = (kind: 'enrich' | 'sync', status: string) => {
    const id = generateId(IdType.Node);
    return database
      .insertInto('notion_migration_runs')
      .values({
        id,
        workspace_id: workspace.id,
        database_id: pageId,
        connection_id: connectionId,
        actor_id: member.id,
        kind,
        status,
        phase: 'apply',
        config: '{}',
        plan_hash: null,
        error: null,
      })
      .execute()
      .then(() => id);
  };
  const enrichRun = await run('enrich', 'running');
  await database
    .insertInto('notion_sync_targets')
    .values({
      database_id: pageId,
      workspace_id: workspace.id,
      connection_id: connectionId,
      actor_id: member.id,
      approved_by: target.id,
      secret_version: 'v',
      external_identity: 'e',
      source_database_id: randomUUID(),
      data_source_id: randomUUID(),
      parent_id: spaceId,
      config: JSON.stringify({ kept: true }),
      policy: 'on',
      version: 1,
      baseline_complete: true,
      cursor: null,
      active_run_id: null,
    })
    .execute();
  const operation = async (stepState: string) => {
    const linkId = generateId(IdType.Node);
    const operationId = generateId(IdType.Node);
    await database
      .insertInto('notion_page_links')
      .values({
        id: linkId,
        workspace_id: workspace.id,
        page_id: generateId(IdType.Page),
        actor_id: member.id,
        connection_id: connectionId,
        secret_version: 'v',
        source_id: randomUUID(),
        source_workspace: 'w',
        baseline: null,
      } as never)
      .execute();
    await database
      .insertInto('notion_page_operations')
      .values({
        id: operationId,
        link_id: linkId,
        actor_id: member.id,
        preview_id: generateId(IdType.Node),
        status: 'waiting',
        data: JSON.stringify({
          steps: [{ state: stepState, body: { text: 'draft' } }],
          completed: 0,
          message: null,
        }),
        lease_until: null,
      } as never)
      .execute();
    await database
      .insertInto('notion_page_approvals')
      .values({
        id: generateId(IdType.Node),
        link_id: linkId,
        actor_id: member.id,
        version: 1,
        secret: 'synthetic',
        identity: '{}',
        account: '{}',
        expires_at: new Date(Date.now() + 60_000),
      } as never)
      .execute();
    return operationId;
  };
  const reserved = await operation('pending');
  const sent = await operation('sending');

  const socket = new TestSocket();
  const context = { id: target.id, deviceId: device.id };
  expect(
    await socketService.addConnection(
      await socketService.initSocket(context, client),
      socket as unknown as WebSocket
    )
  ).toBe(true);
  const ticket = await socketService.initSocket(context, client);

  expect((await suspend(target.id)).statusCode).toBe(200);
  // 4001 tells the client that it has to sign in again.
  expect(socket.close).toHaveBeenCalledExactlyOnceWith(4001);

  const checkEnded = async () => {
    expect(
      (await call(session, 'POST', '/client/v1/accounts/sync', {})).statusCode
    ).toBe(401);
    expect(await useKey()).not.toBe(200);
    expect(await useManager()).not.toBe(200);
    for (const table of ['agent_keys', 'agent_management_keys'] as const)
      expect(
        await database
          .selectFrom(table)
          .select('id')
          .where('account_id', '=', target.id)
          .where('revoked_at', 'is', null)
          .execute()
      ).toEqual([]);
    expect(
      await database
        .selectFrom('agent_membership_delegations')
        .select('enabled')
        .where('account_id', '=', target.id)
        .execute()
    ).toEqual([{ enabled: false }]);
    expect(
      await database
        .selectFrom('notion_sync_targets')
        .select(['policy', 'version', 'config'])
        .where('database_id', '=', pageId)
        .executeTakeFirstOrThrow()
    ).toEqual({
      policy: 'off',
      version: 2,
      config: { kept: true, stopReason: expect.stringContaining('suspended') },
    });
    expect(
      await database
        .selectFrom('notion_migration_runs')
        .select('status')
        .where('id', '=', enrichRun)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: 'paused' });
    const operations = await database
      .selectFrom('notion_page_operations')
      .select(['id', 'status', 'generation'])
      .where('id', 'in', [reserved, sent])
      .execute();
    expect(operations).toHaveLength(2);
    expect(operations).toEqual(
      expect.arrayContaining([
        { id: reserved, status: 'blocked', generation: 1 },
        { id: sent, status: 'uncertain', generation: 1 },
      ])
    );
    expect(
      await database
        .selectFrom('notion_page_approvals')
        .select('id')
        .where('actor_id', '=', member.id)
        .where('secret', 'is not', null)
        .execute()
    ).toEqual([]);
  };
  await checkEnded();
  const late = new TestSocket();
  expect(
    await socketService.addConnection(ticket, late as unknown as WebSocket)
  ).toBe(false);

  expect((await resume(target.id)).statusCode).toBe(200);
  await checkEnded();
  expect((await login(target.email)).statusCode).toBe(200);
});

it('protects the person suspending, the last operator and a workspace with one owner', async () => {
  const self = await suspend(operator.id);
  expect(self.statusCode).toBe(403);
  expect(
    await suspendAccount({ accountId: operator.id, actorId: null })
  ).toEqual({ type: 'last-operator' });
  expect((await readAccount(operator.id)).status).toBe(AccountStatus.Active);

  const owner = await createAccount();
  const invited = await createAccount({ status: AccountStatus.Pending });
  const workspace = await createWorkspace({
    createdBy: owner.id,
    name: 'Shared',
  });
  const personal = await createWorkspace({ createdBy: owner.id, name: 'Own' });
  await database
    .updateTable('workspaces')
    .set({ kind: 'personal' })
    .where('id', '=', personal.id)
    .execute();
  for (const workspaceId of [workspace.id, personal.id])
    await createUser({ workspaceId, account: owner, role: 'owner' });
  // Someone who has not signed up cannot look after the workspace.
  await createUser({
    workspaceId: workspace.id,
    account: invited,
    role: 'owner',
  });

  const asked = await suspend(owner.id);
  expect(asked.statusCode).toBe(409);
  expect(asked.json()).toMatchObject({
    code: ApiErrorCode.AccountOnlyOwner,
    workspaces: [{ id: workspace.id, name: 'Shared' }],
  });
  expect((await readAccount(owner.id)).status).toBe(AccountStatus.Active);
  expect((await suspend(owner.id, { confirmOnlyOwner: true })).statusCode).toBe(
    200
  );

  const [first, second] = await Promise.all([createAccount(), createAccount()]);
  const pair = await createWorkspace({ createdBy: first.id });
  for (const account of [first, second])
    await createUser({ workspaceId: pair.id, account, role: 'owner' });
  const both = await Promise.all([suspend(first.id), suspend(second.id)]);
  expect(both.map((response) => response.statusCode).sort()).toEqual([
    200, 409,
  ]);
});

it('lets one of two operators who suspend each other at once succeed', async () => {
  for (let round = 0; round < 5; round++) {
    const other = await createAccount();
    config.administration.operatorAccountIds = [operator.id, other.id];
    const results = await Promise.all([
      suspendAccount({ accountId: other.id, actorId: operator.id }),
      suspendAccount({ accountId: operator.id, actorId: other.id }),
    ]);
    expect(results.map((result) => result.type).sort()).toEqual([
      'denied',
      'success',
    ]);
    const winner = results[0]!.type === 'success' ? operator : other;
    const loser = winner === operator ? other : operator;
    expect(
      await resumeAccount({ accountId: loser.id, actorId: winner.id })
    ).toEqual({ type: 'success' });
  }
});

it('leaves no session when signing in meets a suspension', async () => {
  for (let round = 0; round < 12; round++) {
    const target = await createAccount();
    await Promise.all([
      login(target.email),
      buildLoginSuccessOutput(target, client, { method: 'google' }),
      suspend(target.id),
      login(target.email),
    ]);
    expect(await devicesOf(target.id)).toBe(0);
  }
});

it('leaves no connection when connecting meets a suspension', async () => {
  for (let round = 0; round < 12; round++) {
    const target = await createAccount();
    const { device } = await createDevice({ accountId: target.id });
    const ticket = await socketService.initSocket(
      { id: target.id, deviceId: device.id },
      client
    );
    const socket = new TestSocket();
    const [connected] = await Promise.all([
      socketService.addConnection(ticket, socket as unknown as WebSocket),
      suspend(target.id),
    ]);
    if (connected) expect(socket.close).toHaveBeenCalledWith(4001);
    expect(socket.close.mock.calls.length > 0 || connected === false).toBe(
      true
    );
  }
});

it('waits for a request in progress with a key and then refuses the key', async () => {
  const target = await createAccount();
  const other = await createAccount();
  const workspace = await createWorkspace({ createdBy: other.id });
  await createUser({
    workspaceId: workspace.id,
    account: other,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId: workspace.id,
    account: target,
    role: 'admin',
  });
  const spaceId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const issued = await call(
    await auth(target.id),
    'POST',
    '/client/v1/accounts/agent-keys',
    {
      workspaceId: workspace.id,
      name: 'key',
      scopes: { [spaceId]: 'read' },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }
  );
  const authorization = buildAuthHeader(issued.json().token).authorization;
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const use = withAgentKey(authorization, workspace.id, async () => {
    started();
    await held;
    return 'done';
  });
  await running;
  let finished = false;
  const suspension = suspend(target.id).then((response) => {
    finished = true;
    return response;
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(finished).toBe(false);
  release();
  expect(await use).toBe('done');
  expect((await suspension).statusCode).toBe(200);
  expect(
    await withAgentKey(authorization, workspace.id, async () => 'done')
  ).toBeNull();
});

it('does not accept invitations sent by someone who is suspended', async () => {
  const [owner, inviter, invitee] = await Promise.all([
    createAccount(),
    createAccount(),
    createAccount(),
  ]);
  const workspace = await createWorkspace({ createdBy: owner.id });
  await createUser({
    workspaceId: workspace.id,
    account: owner,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId: workspace.id,
    account: inviter,
    role: 'admin',
  });
  const place = { workspaceId: workspace.id, userId: member.id };
  const spaceId = await createSpaceNode(place);
  const pageId = await createPageNode({
    ...place,
    parentId: spaceId,
    rootId: spaceId,
  });
  const session = await auth(inviter.id);
  const reader = await auth(invitee.id);
  const base = `/client/v1/workspaces/${workspace.id}`;
  const page = await call(
    session,
    'POST',
    `${base}/page-shares/${pageId}/invitations`,
    {
      email: invitee.email,
      role: 'viewer',
    }
  );
  const space = await call(
    session,
    'POST',
    `${base}/space-invitations/${spaceId}`,
    { email: invitee.email, role: 'viewer' }
  );
  expect(page.json().token).toEqual(expect.any(String));
  expect(space.json().token).toEqual(expect.any(String));
  expect((await suspend(inviter.id)).statusCode).toBe(200);
  for (const [kind, token] of [
    ['page', page.json().token],
    ['space', space.json().token],
  ])
    expect(
      (
        await call(
          reader,
          'POST',
          `/client/v1/workspaces/${kind}-invitations/accept`,
          { token }
        )
      ).statusCode
    ).toBeGreaterThanOrEqual(400);
  expect(
    await database
      .selectFrom('users')
      .select('id')
      .where('workspace_id', '=', workspace.id)
      .where('account_id', '=', invitee.id)
      .where('status', '=', UserStatus.Active)
      .execute()
  ).toEqual([]);
});

it('keeps a suspended account closed in the database itself', async () => {
  const target = await createAccount();
  expect((await suspend(target.id)).statusCode).toBe(200);
  await expect(
    database
      .updateTable('accounts')
      .set({ status: AccountStatus.Active })
      .where('id', '=', target.id)
      .execute()
  ).rejects.toThrow('account is suspended');
  await expect(createDevice({ accountId: target.id })).rejects.toThrow(
    'account is suspended'
  );
  // A session left behind by any other means is refused as well.
  await expect(
    suspendAccount({ accountId: target.id, actorId: operator.id })
  ).resolves.toMatchObject({ type: 'success', alreadySuspended: true });
});
