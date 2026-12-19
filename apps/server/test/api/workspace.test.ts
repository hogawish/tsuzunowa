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
  UserStatus,
  WorkspaceStatus,
  generateId,
  usersCreateOutputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();

beforeAll(async () => {
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('workspace access', () => {
  it('advertises the effective per-file limit to an active member', async () => {
    const account = await createAccount();
    const workspace = await createWorkspace({ createdBy: account.id });
    await createUser({
      workspaceId: workspace.id,
      account,
      role: 'collaborator',
    });
    const { token } = await createDevice({ accountId: account.id });
    const get = async () => {
      const response = await app.inject({
        method: 'GET',
        url: `/client/v1/workspaces/${workspace.id}/`,
        headers: buildAuthHeader(token),
      });
      expect(response.statusCode).toBe(200);
      return response.json().maxFileSize;
    };
    const set = (kind: 'team' | 'personal', limit: string | null) =>
      database
        .updateTable('workspaces')
        .set({ kind, max_file_size: limit })
        .where('id', '=', workspace.id)
        .execute();
    const original = config.workspace;
    try {
      config.workspace = {
        ...original,
        personal: { maxPerAccount: 1, maxFileSize: '400' },
      };
      await set('team', null);
      expect(await get()).toBeUndefined();
      await set('team', '500');
      expect(await get()).toBe('500');
      await set('personal', '500');
      expect(await get()).toBe('400');
      await set('personal', '200');
      expect(await get()).toBe('200');
      await set('personal', null);
      expect(await get()).toBe('400');
      await set('team', '0');
      expect(await get()).toBe('0');
    } finally {
      config.workspace = original;
    }
  });

  it('rejects users with role none', async () => {
    const account = await createAccount({
      email: 'no-role@example.com',
      password: 'Password123!',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
      status: WorkspaceStatus.Active,
    });

    await createUser({
      workspaceId: workspace.id,
      account,
      role: 'none',
    });

    const { token } = await createDevice({ accountId: account.id });

    const response = await app.inject({
      method: 'GET',
      url: `/client/v1/workspaces/${workspace.id}`,
      headers: buildAuthHeader(token),
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.WorkspaceNoAccess,
    });
  });
});

describe('workspace readonly guard', () => {
  it('rejects mutations when workspace is not active (readonly)', async () => {
    const account = await createAccount({
      email: 'readonly@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
      status: WorkspaceStatus.Readonly,
    });

    const user = await createUser({
      workspaceId: workspace.id,
      account,
      role: 'owner',
    });

    const { token } = await createDevice({ accountId: account.id });

    const mutation = buildCreateNodeMutation({
      nodeId: generateId(IdType.Space),
      attributes: {
        type: 'space',
        name: 'Readonly Space',
        visibility: 'private',
        collaborators: {
          [user.id]: 'admin',
        },
      },
    });

    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/mutations`,
      headers: buildAuthHeader(token),
      payload: {
        mutations: [mutation],
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.WorkspaceNoAccess,
    });
  });
});

describe('workspace user invites', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lets a mixed-case invitee register into the invited workspace', async () => {
    vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
    const owner = await createAccount({
      email: 'case-invite-owner@example.com',
    });
    const workspace = await createWorkspace({ createdBy: owner.id });
    await createUser({
      workspaceId: workspace.id,
      account: owner,
      role: 'owner',
    });
    const { token } = await createDevice({ accountId: owner.id });
    const address = 'Mixed.Case@Example.com';

    const invite = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/users`,
      headers: buildAuthHeader(token),
      payload: { users: [{ email: address, role: 'collaborator' }] },
    });
    expect(invite.statusCode).toBe(200);
    const { users, errors } = usersCreateOutputSchema.parse(invite.json());
    expect(errors).toEqual([]);
    expect(users).toHaveLength(1);
    const membership = await database
      .selectFrom('users')
      .select('account_id')
      .where('id', '=', users[0]!.id)
      .executeTakeFirstOrThrow();

    const register = await app.inject({
      method: 'POST',
      url: '/client/v1/auth/email/register',
      payload: { email: address, name: 'Mixed Case', password: 'Password123!' },
    });
    expect(register.statusCode).toBe(200);
    expect(register.json()).toMatchObject({
      type: 'success',
      account: { id: membership.account_id, email: 'mixed.case@example.com' },
      workspaces: [
        {
          id: workspace.id,
          user: { id: users[0]!.id, role: 'collaborator' },
        },
      ],
    });

    const accounts = await database
      .selectFrom('accounts')
      .select(['id', 'email', 'status'])
      .where('email', 'in', [address, 'mixed.case@example.com'])
      .execute();
    expect(accounts).toEqual([
      {
        id: membership.account_id,
        email: 'mixed.case@example.com',
        status: AccountStatus.Active,
      },
    ]);
  });

  it('rejects invites from non-admin roles', async () => {
    const account = await createAccount({
      email: 'invite@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    await createUser({
      workspaceId: workspace.id,
      account,
      role: 'guest',
    });

    const { token } = await createDevice({ accountId: account.id });

    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/users`,
      headers: buildAuthHeader(token),
      payload: {
        users: [
          {
            email: 'new-user@example.com',
            role: 'collaborator',
          },
        ],
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.UserInviteNoAccess,
    });
  });
});

describe('workspace role updates', () => {
  it('rejects role updates from non-admin users', async () => {
    const account = await createAccount({
      email: 'role-update@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: account.id,
    });

    await createUser({
      workspaceId: workspace.id,
      account,
      role: 'guest',
    });

    const targetAccount = await createAccount({
      email: 'role-target@example.com',
    });

    const targetUser = await createUser({
      workspaceId: workspace.id,
      account: targetAccount,
      role: 'collaborator',
    });

    const { token } = await createDevice({ accountId: account.id });

    const response = await app.inject({
      method: 'PATCH',
      url: `/client/v1/workspaces/${workspace.id}/users/${targetUser.id}/role`,
      headers: buildAuthHeader(token),
      payload: {
        role: 'admin',
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      code: ApiErrorCode.UserUpdateNoAccess,
    });
  });

  it('sets status to Removed when role is none', async () => {
    const ownerAccount = await createAccount({
      email: 'role-owner@example.com',
    });

    const workspace = await createWorkspace({
      createdBy: ownerAccount.id,
    });

    await createUser({
      workspaceId: workspace.id,
      account: ownerAccount,
      role: 'owner',
    });

    const memberAccount = await createAccount({
      email: 'role-member@example.com',
    });

    const memberUser = await createUser({
      workspaceId: workspace.id,
      account: memberAccount,
      role: 'collaborator',
    });

    const { token } = await createDevice({ accountId: ownerAccount.id });

    const response = await app.inject({
      method: 'PATCH',
      url: `/client/v1/workspaces/${workspace.id}/users/${memberUser.id}/role`,
      headers: buildAuthHeader(token),
      payload: {
        role: 'none',
      },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { status: number; role: string };
    expect(body.role).toBe('none');
    expect(body.status).toBe(UserStatus.Removed);

    const updatedUser = await database
      .selectFrom('users')
      .selectAll()
      .where('id', '=', memberUser.id)
      .executeTakeFirst();

    expect(updatedUser?.status).toBe(UserStatus.Removed);
    expect(updatedUser?.role).toBe('none');
  });
});
