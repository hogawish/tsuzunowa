import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  AccountStatus,
  ApiErrorCode,
  IdType,
  generateId,
  getNodeModel,
  MutationStatus,
  type WorkspaceRole,
  type LoginSuccessOutput,
  type WorkspaceOutput,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { workspaceConfigSchema } from '@colanode/server/lib/config/workspace';
import { eventBus } from '@colanode/server/lib/event-bus';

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
const originalWorkspaceConfig = config.workspace;
const originalAdministrationConfig = config.administration;
const password = 'Synthetic-password-123';
const defaultSpaceCreation = {
  spaceCreation: 'members',
  allowedSpaceCreatorUserIds: [],
};

beforeAll(async () => {
  await app.ready();
});

afterEach(() => {
  config.workspace = originalWorkspaceConfig;
  config.administration = originalAdministrationConfig;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
});

const login = async (email: string) => {
  const response = await app.inject({
    method: 'POST',
    url: '/client/v1/auth/email/login',
    payload: { email, password },
  });
  expect(response.statusCode).toBe(200);
  const body = response.json<LoginSuccessOutput>();
  expect(body.type).toBe('success');
  return body;
};

const postWorkspace = (token: string, kind?: 'personal' | 'team') =>
  app.inject({
    method: 'POST',
    url: '/client/v1/workspaces',
    headers: buildAuthHeader(token),
    payload: { name: 'Explicit Workspace', kind },
  });

describe('workspace creation configuration', () => {
  it('defaults to all and preserves existing Workspace settings', () => {
    expect(workspaceConfigSchema.parse(undefined)).toEqual({
      creation: 'all',
      allowedCreatorAccountIds: [],
      ...defaultSpaceCreation,
    });
    expect(workspaceConfigSchema.parse({ maxFileSize: '1024' })).toEqual({
      maxFileSize: '1024',
      creation: 'all',
      allowedCreatorAccountIds: [],
      ...defaultSpaceCreation,
    });
  });

  it('accepts generated account IDs and an empty allowlist', () => {
    const id = generateId(IdType.Account);
    const creation = 'allowlist';
    expect(
      workspaceConfigSchema.parse({ creation, allowedCreatorAccountIds: [id] })
    ).toEqual({
      creation,
      allowedCreatorAccountIds: [id],
      ...defaultSpaceCreation,
    });
    expect(workspaceConfigSchema.parse({ creation })).toEqual({
      creation,
      allowedCreatorAccountIds: [],
      ...defaultSpaceCreation,
    });
  });

  it('rejects invalid modes, account IDs, and allowlist shapes', () => {
    const invalid = [
      { creation: 'admin' },
      { allowedCreatorAccountIds: generateId(IdType.Account) },
      { allowedCreatorAccountIds: ['', 0] },
      { allowedCreatorAccountIds: ['owner@example.invalid'] },
      { allowedCreatorAccountIds: [generateId(IdType.User)] },
      { allowedCreatorAccountIds: [generateId(IdType.Account) + ' '] },
      { spaceCreation: 'admin' },
      { allowedSpaceCreatorUserIds: [generateId(IdType.Account)] },
    ];
    for (const value of invalid)
      expect(workspaceConfigSchema.safeParse(value).success).toBe(false);
  });
});

describe('managed Workspace creation', () => {
  it.each(['all', 'allowlist'])(
    'provisions on login and accepts explicit creation for an eligible account in %s mode',
    async (creation) => {
      const account = await createAccount({ password });
      config.workspace = workspaceConfigSchema.parse({
        creation,
        allowedCreatorAccountIds: creation === 'allowlist' ? [account.id] : [],
      });

      const session = await login(account.email);
      expect(session.workspaces).toMatchObject([
        {
          name: `${account.name}'s Workspace`,
          user: { accountId: account.id, role: 'owner' },
        },
      ]);

      const response = await postWorkspace(session.token);
      expect(response.statusCode).toBe(200);
      const workspace = response.json<WorkspaceOutput>();
      expect(workspace).toMatchObject({
        name: 'Explicit Workspace',
        user: { accountId: account.id, role: 'owner' },
      });
      expect(workspace.id).not.toBe(session.workspaces[0]?.id);
    }
  );

  it('issues a session and denies explicit creation without provisioning a Workspace or membership', async () => {
    const [allowed, denied] = await Promise.all([
      createAccount({ password }),
      createAccount({ password }),
    ]);
    config.workspace = workspaceConfigSchema.parse({
      creation: 'allowlist',
      allowedCreatorAccountIds: [allowed.id],
    });
    const publish = vi.spyOn(eventBus, 'publish');

    const session = await login(denied.email);
    expect(session.account.id).toBe(denied.id);
    expect(session.workspaces).toEqual([]);
    const capabilities = await app.inject({
      method: 'GET',
      url: '/client/v1/accounts/creation-capabilities',
      headers: buildAuthHeader(session.token),
    });
    expect(capabilities.statusCode).toBe(200);
    expect(capabilities.json()).toEqual({
      createWorkspace: false,
      moveWorkspace: 'no',
    });
    const response = await postWorkspace(session.token);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.WorkspaceNoAccess,
    });

    const [owned, memberships] = await Promise.all([
      database
        .selectFrom('workspaces')
        .select('id')
        .where('created_by', '=', denied.id)
        .execute(),
      database
        .selectFrom('users')
        .select('id')
        .where('account_id', '=', denied.id)
        .execute(),
    ]);
    expect(owned).toEqual([]);
    expect(memberships).toEqual([]);
    const events = publish.mock.calls.map(([event]) => event.type);
    expect(events).not.toContain('workspace.created');
    expect(events).not.toContain('user.created');
  });

  it('allows an account with no memberships to sign in and redeem a page invitation', async () => {
    config.workspace = workspaceConfigSchema.parse({ creation: 'allowlist' });
    const [owner, recipient] = await Promise.all([
      createAccount(),
      createAccount({ password }),
    ]);
    const workspace = await createWorkspace({ createdBy: owner.id });
    const user = await createUser({
      workspaceId: workspace.id,
      role: 'owner',
      account: owner,
    });
    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: user.id,
    });
    const pageId = await createPageNode({
      workspaceId: workspace.id,
      userId: user.id,
      rootId,
      parentId: rootId,
    });
    const ownerDevice = await createDevice({ accountId: owner.id });
    const invitation = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/page-shares/${pageId}/invitations`,
      headers: buildAuthHeader(ownerDevice.token),
      payload: { email: recipient.email, role: 'viewer' },
    });
    expect(invitation.statusCode).toBe(200);

    const session = await login(recipient.email);
    expect(session.workspaces).toEqual([]);
    const accepted = await app.inject({
      method: 'POST',
      url: '/client/v1/workspaces/page-invitations/accept',
      headers: buildAuthHeader(session.token),
      payload: { token: invitation.json<{ token: string }>().token },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toEqual({ workspaceId: workspace.id, pageId });
    expect((await login(recipient.email)).workspaces).toMatchObject([
      { id: workspace.id, user: { accountId: recipient.id, role: 'guest' } },
    ]);
    expect((await postWorkspace(session.token)).statusCode).toBe(403);
  });
});

describe('personal Workspace policy', () => {
  it('applies one shared allowance to automatic and concurrent explicit creation', async () => {
    config.workspace = workspaceConfigSchema.parse({
      creation: 'managed',
      personal: { maxPerAccount: 1, invitations: false },
    });
    const [explicit, firstLogin, mixed] = await Promise.all([
      createAccount({ password }),
      createAccount({ password }),
      createAccount({ password }),
    ]);
    const { token } = await createDevice({ accountId: explicit.id });
    const explicitResponses = await Promise.all([
      postWorkspace(token, 'personal'),
      postWorkspace(token, 'personal'),
      postWorkspace(token),
      postWorkspace(token, 'team'),
    ]);
    expect(
      explicitResponses.map(({ statusCode }) => statusCode).sort()
    ).toEqual([200, 403, 403, 403]);
    expect(
      explicitResponses.find(({ statusCode }) => statusCode === 200)?.json()
    ).toMatchObject({ kind: 'personal' });
    const additional = await postWorkspace(token, 'personal');
    expect(additional.json()).toMatchObject({
      code: ApiErrorCode.PersonalWorkspaceLimitReached,
    });
    const caps = await app.inject({
      url: '/client/v1/accounts/creation-capabilities',
      headers: buildAuthHeader(token),
    });
    expect(caps.json()).toEqual({
      createWorkspace: false,
      moveWorkspace: 'ask',
      requestWorkspace: true,
      personalWorkspace: { used: 1, limit: 1 },
    });

    const automatic = await login(firstLogin.email);
    expect(automatic.workspaces).toHaveLength(1);
    expect(automatic.workspaces[0]).toMatchObject({ kind: 'personal' });
    expect((await postWorkspace(automatic.token, 'personal')).statusCode).toBe(
      403
    );
    expect((await login(explicit.email)).workspaces).toHaveLength(1);

    const mixedDevice = await createDevice({ accountId: mixed.id });
    const [mixedLogin, mixedCreate] = await Promise.all([
      login(mixed.email),
      postWorkspace(mixedDevice.token, 'personal'),
    ]);
    expect(mixedLogin.workspaces).toHaveLength(1);
    expect([200, 403]).toContain(mixedCreate.statusCode);
    if (mixedCreate.statusCode === 200)
      expect(mixedCreate.json().id).toBe(mixedLogin.workspaces[0]?.id);
    const owned = await database
      .selectFrom('workspaces')
      .select('kind')
      .where('created_by', 'in', [explicit.id, firstLogin.id, mixed.id])
      .execute();
    expect(owned).toEqual(
      Array.from({ length: 3 }, () => ({ kind: 'personal' }))
    );
  });

  it('can disable new personal Workspaces while keeping existing memberships available', async () => {
    config.workspace = workspaceConfigSchema.parse({
      creation: 'managed',
      personal: { maxPerAccount: 0 },
    });
    const [newAccount, legacyAccount] = await Promise.all([
      createAccount({ password }),
      createAccount({ password }),
    ]);
    const legacy = await createWorkspace({ createdBy: legacyAccount.id });
    await createUser({
      workspaceId: legacy.id,
      role: 'owner',
      account: legacyAccount,
    });
    const session = await login(newAccount.email);
    expect(session.workspaces).toEqual([]);
    expect((await postWorkspace(session.token, 'personal')).statusCode).toBe(
      403
    );
    const oldLogin = await login(legacyAccount.email);
    expect(oldLogin.workspaces).toHaveLength(1);
    expect(oldLogin.workspaces[0]?.id).toBe(legacy.id);
    expect(oldLogin.workspaces[0]?.kind).toBeUndefined();
  });

  it('blocks new membership through both invitation routes and still allows personal edits', async () => {
    config.workspace = workspaceConfigSchema.parse({
      personal: { maxPerAccount: 1 },
    });
    const [owner, recipient, existing] = await Promise.all([
      createAccount({ password }),
      createAccount(),
      createAccount(),
    ]);
    const loginOwner = await login(owner.email);
    const workspace = loginOwner.workspaces[0]!;
    const member = await createUser({
      workspaceId: workspace.id,
      account: existing,
      role: 'collaborator',
    });
    const rootId = await createSpaceNode({
      workspaceId: workspace.id,
      userId: workspace.user.id,
    });
    const pageId = await createPageNode({
      workspaceId: workspace.id,
      userId: workspace.user.id,
      rootId,
      parentId: rootId,
    });
    const header = buildAuthHeader(loginOwner.token);
    const recipientDevice = await createDevice({ accountId: recipient.id });
    const prefix = `/client/v1/workspaces/${workspace.id}`;
    const invite = () =>
      app.inject({
        method: 'POST',
        url: prefix + `/page-shares/${pageId}/invitations`,
        headers: header,
        payload: { email: recipient.email, role: 'viewer' },
      });
    const first = await invite();
    expect(first.statusCode).toBe(200);

    config.workspace = workspaceConfigSchema.parse({
      personal: { maxPerAccount: 1, invitations: false },
    });
    expect((await invite()).statusCode).toBe(403);
    const direct = await app.inject({
      method: 'POST',
      url: prefix + '/users',
      headers: header,
      payload: { users: [{ email: recipient.email, role: 'collaborator' }] },
    });
    expect(direct.statusCode).toBe(403);
    const accepted = await app.inject({
      method: 'POST',
      url: '/client/v1/workspaces/page-invitations/accept',
      headers: buildAuthHeader(recipientDevice.token),
      payload: { token: first.json<{ token: string }>().token },
    });
    expect(accepted.statusCode).toBe(404);
    const members = await database
      .selectFrom('users')
      .select('account_id')
      .where('workspace_id', '=', workspace.id)
      .execute();
    expect(members).toHaveLength(2);
    expect(members).toContainEqual({ account_id: owner.id });
    expect(members).toContainEqual({ account_id: existing.id });

    const role = (nextRole: WorkspaceRole) =>
      app.inject({
        method: 'PATCH',
        url: prefix + `/users/${member.id}/role`,
        headers: header,
        payload: { role: nextRole },
      });
    expect((await role('guest')).statusCode).toBe(200);
    expect((await role('none')).statusCode).toBe(200);
    expect((await role('collaborator')).statusCode).toBe(403);

    const rename = await app.inject({
      method: 'PATCH',
      url: prefix,
      headers: header,
      payload: { name: 'Personal notes', kind: 'team' },
    });
    expect(rename.statusCode).toBe(200);
    expect(rename.json()).toMatchObject({
      kind: 'personal',
      name: 'Personal notes',
    });
    const team = await postWorkspace(loginOwner.token, 'team');
    expect(team.statusCode).toBe(200);
    expect(team.json()).toMatchObject({ kind: 'team' });
  });
});

describe('server-managed Workspace creation grants', () => {
  it('applies operator grants and revocations to both creation paths and audits state changes once', async () => {
    const [operator, owner, recipient, loginRecipient, inactive] =
      await Promise.all([
        createAccount(),
        createAccount(),
        createAccount({ password }),
        createAccount({ password }),
        createAccount(),
      ]);
    await database
      .updateTable('accounts')
      .set({ status: AccountStatus.Unverified })
      .where('id', '=', inactive.id)
      .execute();
    config.workspace = workspaceConfigSchema.parse({
      creation: 'managed',
      allowedCreatorAccountIds: [owner.id],
    });
    config.administration = { operatorAccountIds: [operator.id, inactive.id] };

    const [operatorDevice, ownerDevice, inactiveDevice] = await Promise.all([
      createDevice({ accountId: operator.id }),
      createDevice({ accountId: owner.id }),
      createDevice({ accountId: inactive.id }),
    ]);
    const owned = await createWorkspace({ createdBy: owner.id });
    await createUser({ workspaceId: owned.id, role: 'owner', account: owner });
    const route = '/client/v1/accounts/workspace-creation-grants';
    const setGrant = (token: string, accountId: string, allowed: boolean) =>
      app.inject({
        method: 'PUT',
        url: route + '/' + accountId,
        headers: buildAuthHeader(token),
        payload: { allowed },
      });
    const lookup = (token: string) =>
      app.inject({
        method: 'POST',
        url: route + '/lookup',
        headers: buildAuthHeader(token),
        payload: { email: recipient.email.toUpperCase() },
      });
    const readGrantPage = (token: string) =>
      app.inject({ url: route + '/', headers: buildAuthHeader(token) });
    const readHistory = (token: string) =>
      app.inject({
        url: route + '/' + recipient.id + '/audit',
        headers: buildAuthHeader(token),
      });
    const getCapabilities = (token: string) =>
      app.inject({
        method: 'GET',
        url: '/client/v1/accounts/creation-capabilities',
        headers: buildAuthHeader(token),
      });

    expect((await getCapabilities(operatorDevice.token)).json()).toEqual({
      createWorkspace: true,
      moveWorkspace: 'free',
      manageWorkspaceCreation: true,
    });
    expect((await setGrant(ownerDevice.token, owner.id, true)).statusCode).toBe(
      403
    );
    expect((await lookup(ownerDevice.token)).statusCode).toBe(403);
    expect((await lookup(inactiveDevice.token)).statusCode).toBe(403);
    expect((await readGrantPage(ownerDevice.token)).statusCode).toBe(403);
    expect((await readHistory(ownerDevice.token)).statusCode).toBe(403);
    expect((await readGrantPage(inactiveDevice.token)).statusCode).toBe(403);
    expect(
      (await setGrant(operatorDevice.token, inactive.id, true)).statusCode
    ).toBe(409);
    expect(
      (await setGrant(operatorDevice.token, generateId(IdType.Account), true))
        .statusCode
    ).toBe(404);
    const initial = await lookup(operatorDevice.token);
    expect(initial.json()).toMatchObject({
      accountId: recipient.id,
      active: true,
      allowed: false,
      changedBy: null,
    });
    expect(Object.keys(initial.json()).sort()).toEqual(
      [
        'accountId',
        'name',
        'email',
        'active',
        'allowed',
        'changedBy',
        'changedAt',
      ].sort()
    );

    const session = await login(recipient.email);
    expect(session.workspaces).toEqual([]);
    expect((await postWorkspace(session.token)).statusCode).toBe(403);

    const grants = await Promise.all([
      setGrant(operatorDevice.token, recipient.id, true),
      setGrant(operatorDevice.token, recipient.id, true),
    ]);
    for (const grant of grants) expect(grant.statusCode).toBe(200);
    expect(grants[0].json()).toEqual(grants[1].json());
    const current = await readGrantPage(operatorDevice.token);
    expect(current.statusCode).toBe(200);
    expect(current.headers['cache-control']).toBe('private, no-store');
    expect(current.json().items).toContainEqual({
      ...grants[0].json(),
      name: recipient.name,
      email: recipient.email,
      active: true,
    });
    expect((await getCapabilities(session.token)).json()).toEqual({
      createWorkspace: true,
      moveWorkspace: 'ask',
    });
    expect((await postWorkspace(session.token)).statusCode).toBe(200);

    expect(
      (await setGrant(operatorDevice.token, loginRecipient.id, true)).statusCode
    ).toBe(200);
    const [firstLogin, secondLogin] = await Promise.all([
      login(loginRecipient.email),
      login(loginRecipient.email),
    ]);
    expect(firstLogin.workspaces).toMatchObject([
      { user: { accountId: loginRecipient.id, role: 'owner' } },
    ]);
    expect(secondLogin.workspaces).toEqual(firstLogin.workspaces);
    const autoCreated = await database
      .selectFrom('workspaces')
      .where('created_by', '=', loginRecipient.id)
      .select('id')
      .execute();
    expect(autoCreated).toEqual([{ id: firstLogin.workspaces[0]?.id }]);
    expect(
      (await setGrant(operatorDevice.token, recipient.id, false)).statusCode
    ).toBe(200);
    expect((await getCapabilities(session.token)).json()).toEqual({
      createWorkspace: false,
      moveWorkspace: 'ask',
      requestWorkspace: true,
    });
    expect((await postWorkspace(session.token)).statusCode).toBe(403);
    expect((await login(recipient.email)).workspaces).toHaveLength(1);
    expect(
      (await readGrantPage(operatorDevice.token)).json().items
    ).not.toContainEqual(expect.objectContaining({ accountId: recipient.id }));
    const audit = await readHistory(operatorDevice.token);
    expect(audit.statusCode).toBe(200);
    expect(audit.headers['cache-control']).toBe('private, no-store');
    expect(audit.json()).toEqual({
      items: [false, true].map((allowed) => ({
        allowed,
        sequence: expect.stringMatching(/^\d+$/),
        changedBy: operator.id,
        actorName: operator.name,
        changedAt: expect.any(String),
      })),
      nextCursor: null,
    });

    const events = await database
      .selectFrom('workspace_creation_audit')
      .select(['allowed', 'changed_by'])
      .where('target_account_id', '=', recipient.id)
      .orderBy('sequence', 'asc')
      .execute();
    expect(events).toEqual([
      { allowed: true, changed_by: operator.id },
      { allowed: false, changed_by: operator.id },
    ]);

    config.administration = { operatorAccountIds: [] };
    expect((await lookup(operatorDevice.token)).statusCode).toBe(403);
    expect((await readGrantPage(operatorDevice.token)).statusCode).toBe(403);
    expect((await readHistory(operatorDevice.token)).statusCode).toBe(403);
    expect(
      (await setGrant(operatorDevice.token, recipient.id, true)).statusCode
    ).toBe(403);

    config.administration = { operatorAccountIds: [operator.id] };
    config.workspace = workspaceConfigSchema.parse({ creation: 'allowlist' });
    expect(
      (await setGrant(operatorDevice.token, recipient.id, true)).statusCode
    ).toBe(403);
    expect((await postWorkspace(session.token)).statusCode).toBe(403);
  });

  it('lets operators create Workspaces until access is revoked or they stop being operators', async () => {
    const [operator, other] = await Promise.all([
      createAccount({ password }),
      createAccount({ password }),
    ]);
    config.workspace = workspaceConfigSchema.parse({ creation: 'managed' });
    config.administration = { operatorAccountIds: [operator.id] };

    const { token, workspaces } = await login(operator.email);
    expect(workspaces).toMatchObject([
      { user: { accountId: operator.id, role: 'owner' } },
    ]);
    expect((await login(other.email)).workspaces).toEqual([]);
    expect((await postWorkspace(token)).statusCode).toBe(200);

    const route = '/client/v1/accounts/workspace-creation-grants/';
    const headers = buildAuthHeader(token);
    const setGrant = (allowed: boolean) =>
      app.inject({
        method: 'PUT',
        url: route + operator.id,
        headers,
        payload: { allowed },
      });
    const lookup = await app.inject({
      method: 'POST',
      url: route + 'lookup',
      headers,
      payload: { email: operator.email },
    });
    expect(lookup.json()).toMatchObject({
      allowed: true,
      changedBy: null,
      changedAt: null,
    });

    // Without a recorded grant, leaving the list of operators ends it.
    config.administration = { operatorAccountIds: [] };
    expect((await postWorkspace(token)).statusCode).toBe(403);

    config.administration = { operatorAccountIds: [operator.id] };
    expect((await setGrant(false)).json()).toMatchObject({
      allowed: false,
      changedBy: operator.id,
    });
    expect((await postWorkspace(token)).statusCode).toBe(403);
    expect((await setGrant(true)).json()).toMatchObject({ allowed: true });
    expect((await postWorkspace(token)).statusCode).toBe(200);
  });

  it('pages current grants and audit entries without returning revoked grants', async () => {
    const operator = await createAccount();
    const accounts = await Promise.all(
      Array.from({ length: 29 }, () => createAccount())
    );
    const revoked = accounts.at(-1)!;
    const selected = accounts[0]!;
    const { token } = await createDevice({ accountId: operator.id });
    config.workspace = workspaceConfigSchema.parse({ creation: 'managed' });
    config.administration = { operatorAccountIds: [operator.id] };

    const entry = (accountId: string, allowed: boolean) => ({
      target_account_id: accountId,
      allowed,
      changed_by: operator.id,
    });
    const changes = await database
      .insertInto('workspace_creation_audit')
      .values([
        ...accounts.map(({ id }) => entry(id, true)),
        ...Array.from({ length: 27 }, (_, i) =>
          entry(selected.id, i % 2 === 1)
        ),
        entry(revoked.id, false),
      ])
      .returning(['sequence', 'target_account_id'])
      .execute();
    const headers = buildAuthHeader(token);
    const route = '/client/v1/accounts/workspace-creation-grants';
    const get = (url: string, cursor?: string) =>
      app.inject({ url: url + (cursor ? '?cursor=' + cursor : ''), headers });

    const first = (await get(route + '/')).json();
    const second = (await get(route + '/', first.nextCursor)).json();
    expect(first.items).toHaveLength(25);
    expect(first.nextCursor).toBe(first.items.at(-1).accountId);
    expect(second.nextCursor).toBeNull();
    const actualIds = [...first.items, ...second.items].map(
      ({ accountId }) => accountId
    );
    expect(actualIds).toEqual([...new Set(actualIds)].sort());
    expect(actualIds).toEqual(
      expect.arrayContaining(accounts.slice(1, -1).map(({ id }) => id))
    );
    expect(actualIds).not.toContain(revoked.id);
    expect(actualIds).not.toContain(selected.id);

    const auditUrl = route + '/' + selected.id + '/audit';
    const head = (await get(auditUrl)).json();
    const tail = (await get(auditUrl, head.nextCursor)).json();
    expect(head.items).toHaveLength(25);
    expect(head.nextCursor).toBe(head.items.at(-1).sequence);
    expect(tail.nextCursor).toBeNull();
    expect(
      [...head.items, ...tail.items].map(({ sequence }) => sequence)
    ).toEqual(
      changes
        .filter((change) => change.target_account_id === selected.id)
        .map(({ sequence }) => sequence)
        .reverse()
    );
    expect((await get(auditUrl, '9223372036854775808')).statusCode).toBe(400);
    expect((await get(route + '/', 'abc')).statusCode).toBe(400);
  });
});

describe('managed Space creation', () => {
  it.each([
    ['members', 'collaborator', false, true],
    ['admins', 'collaborator', false, false],
    ['admins', 'admin', false, true],
    ['allowlist', 'owner', false, false],
    ['allowlist', 'collaborator', true, true],
    ['allowlist', 'guest', true, false],
  ] as const)(
    '%s policy evaluates the %s role and explicit grants before writing',
    async (spaceCreation, role, grant, expected) => {
      const account = await createAccount();
      const workspace = await createWorkspace({ createdBy: account.id });
      const user = await createUser({
        workspaceId: workspace.id,
        account,
        role: role as WorkspaceRole,
      });
      const { token } = await createDevice({ accountId: account.id });
      config.workspace = workspaceConfigSchema.parse({
        spaceCreation,
        allowedSpaceCreatorUserIds: grant ? [user.id] : [],
      });
      const headers = buildAuthHeader(token);
      const base = `/client/v1/workspaces/${workspace.id}`;
      const capabilities = await app.inject({
        method: 'GET',
        url: base + '/creation-capabilities',
        headers,
      });
      expect(capabilities.statusCode).toBe(200);
      expect(capabilities.json()).toEqual({ createSpace: expected });

      const mutationsUrl = base + '/mutations';
      const id = generateId(IdType.Space);
      const updateId = generateId(IdType.Update);
      const createdAt = new Date().toISOString();
      const document = new YDoc();
      document.update(getNodeModel('space').attributesSchema, {
        type: 'space',
        name: 'Managed Space',
        visibility: 'private',
        collaborators: { [user.id]: 'admin' },
      });
      const response = await app.inject({
        method: 'POST',
        url: mutationsUrl,
        headers,
        payload: {
          mutations: [
            {
              type: 'node.create',
              id: generateId(IdType.Mutation),
              createdAt,
              data: {
                nodeId: id,
                updateId,
                createdAt,
                data: document.getEncodedState(),
              },
            },
          ],
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().results[0].status).toBe(
        expected ? MutationStatus.CREATED : MutationStatus.FORBIDDEN
      );
      const stored = await database
        .selectFrom('nodes')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      const update = await database
        .selectFrom('node_updates')
        .select('id')
        .where('id', '=', updateId)
        .executeTakeFirst();
      expect(!!stored).toBe(expected);
      expect(!!update).toBe(expected);

      if (spaceCreation === 'admins' && role === 'collaborator') {
        const parentId = await createSpaceNode({
          workspaceId: workspace.id,
          userId: user.id,
        });
        const pageId = generateId(IdType.Page);
        const page = new YDoc();
        page.update(getNodeModel('page').attributesSchema, {
          type: 'page',
          name: 'Existing Space work',
          parentId,
        });
        const withinExistingSpace = await app.inject({
          method: 'POST',
          url: mutationsUrl,
          headers,
          payload: {
            mutations: [
              {
                type: 'node.create',
                id: generateId(IdType.Mutation),
                createdAt,
                data: {
                  nodeId: pageId,
                  updateId: generateId(IdType.Update),
                  createdAt,
                  data: page.getEncodedState(),
                },
              },
            ],
          },
        });
        expect(withinExistingSpace.json().results[0].status).toBe(
          MutationStatus.CREATED
        );
      }
    }
  );
});

it('lets workspace administrators tighten Space creation while preserving the server ceiling and existing pages', async () => {
  const adminAccount = await createAccount();
  const memberAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: adminAccount.id });
  const otherWorkspace = await createWorkspace({ createdBy: memberAccount.id });
  const [admin, member, otherMember, adminDevice, memberDevice] =
    await Promise.all([
      createUser({
        workspaceId: workspace.id,
        account: adminAccount,
        role: 'admin',
      }),
      createUser({
        workspaceId: workspace.id,
        account: memberAccount,
        role: 'collaborator',
      }),
      createUser({
        workspaceId: otherWorkspace.id,
        account: memberAccount,
        role: 'collaborator',
      }),
      createDevice({ accountId: adminAccount.id }),
      createDevice({ accountId: memberAccount.id }),
    ]);

  const parentId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const base = `/client/v1/workspaces/${workspace.id}`;
  const policy = base + '/space-creation-policy';
  const adminHeaders = buildAuthHeader(adminDevice.token);
  const memberHeaders = buildAuthHeader(memberDevice.token);
  const read = (url: string, headers = memberHeaders) =>
    app.inject({ method: 'GET', url, headers });
  const update = (adminsOnly: boolean, headers = adminHeaders) =>
    app.inject({
      method: 'PUT',
      url: policy,
      headers,
      payload: { adminsOnly },
    });
  const submitNode = async (
    name: string,
    type: 'page' | 'space',
    headers = memberHeaders
  ) => {
    const ydoc = new YDoc();
    const nodeId = generateId(type === 'space' ? IdType.Space : IdType.Page);
    const updateId = generateId(IdType.Update);
    ydoc.update(
      getNodeModel(type).attributesSchema,
      type === 'space'
        ? {
            type,
            name,
            visibility: 'private',
            collaborators: { [member.id]: 'admin' },
          }
        : { type, name, parentId }
    );
    const createdAt = new Date().toISOString();
    const response = await app.inject({
      method: 'POST',
      url: base + '/mutations',
      headers,
      payload: {
        mutations: [
          {
            id: generateId(IdType.Mutation),
            type: 'node.create',
            createdAt,
            data: { nodeId, updateId, createdAt, data: ydoc.getEncodedState() },
          },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    return { nodeId, updateId, status: response.json().results[0].status };
  };

  expect((await read(policy, adminHeaders)).json()).toEqual({
    adminsOnly: false,
    serverPolicy: 'members',
  });
  expect((await read(policy)).statusCode).toBe(403);
  expect((await update(true, memberHeaders)).statusCode).toBe(403);
  expect((await read(base + '/creation-capabilities')).json().createSpace).toBe(
    true
  );
  expect((await update(true)).json()).toEqual({
    adminsOnly: true,
    serverPolicy: 'members',
  });
  expect((await read(policy, adminHeaders)).json().adminsOnly).toBe(true);
  expect((await read(base + '/creation-capabilities')).json().createSpace).toBe(
    false
  );
  expect(
    (await read(base + '/creation-capabilities', adminHeaders)).json()
      .createSpace
  ).toBe(true);
  expect(
    (
      await read(
        `/client/v1/workspaces/${otherWorkspace.id}/creation-capabilities`
      )
    ).json().createSpace
  ).toBe(true);

  const denied = await submitNode('Restricted Space', 'space');
  expect(denied.status).toBe(MutationStatus.FORBIDDEN);
  expect(
    await database
      .selectFrom('nodes')
      .select('id')
      .where('id', '=', denied.nodeId)
      .execute()
  ).toEqual([]);
  expect(
    await database
      .selectFrom('node_updates')
      .select('id')
      .where('id', '=', denied.updateId)
      .execute()
  ).toEqual([]);
  expect((await submitNode('Page in permitted Space', 'page')).status).toBe(
    MutationStatus.CREATED
  );

  config.workspace = workspaceConfigSchema.parse({
    spaceCreation: 'allowlist',
    allowedSpaceCreatorUserIds: [member.id, otherMember.id],
  });
  expect((await read(base + '/creation-capabilities')).json().createSpace).toBe(
    false
  );
  expect(
    (
      await submitNode(
        'Administrator outside the allowlist',
        'space',
        adminHeaders
      )
    ).status
  ).toBe(MutationStatus.FORBIDDEN);
  expect((await update(false)).json()).toEqual({
    adminsOnly: false,
    serverPolicy: 'allowlist',
  });
  expect((await read(base + '/creation-capabilities')).json().createSpace).toBe(
    true
  );
  expect((await submitNode('Restored workspace policy', 'space')).status).toBe(
    MutationStatus.CREATED
  );
  expect(
    (await read(base + '/creation-capabilities', adminHeaders)).json()
      .createSpace
  ).toBe(false);

  await database
    .updateTable('users')
    .set({ role: 'collaborator' })
    .where('id', '=', admin.id)
    .execute();
  expect((await update(true)).statusCode).toBe(403);
});
