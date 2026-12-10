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

const postWorkspace = (token: string) =>
  app.inject({
    method: 'POST',
    url: '/client/v1/workspaces',
    headers: buildAuthHeader(token),
    payload: { name: 'Explicit Workspace' },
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
    expect(capabilities.json()).toEqual({ createWorkspace: false });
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
