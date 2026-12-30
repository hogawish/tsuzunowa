import { afterAll, afterEach, expect, it } from 'vitest';

import {
  type AccessPerson,
  AccountStatus,
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  type SpaceCreationOutput,
  spaceCreationPolicyOutputSchema,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  resumeAccount,
  suspendAccount,
} from '@colanode/server/lib/account-suspension';
import { config } from '@colanode/server/lib/config';
import { canCreateSpace } from '@colanode/server/lib/creation-policy';

import {
  createRequest,
  createTeam,
  recordedBy,
  signIn,
} from '../helpers/access';
import { buildTestApp } from '../helpers/app';
import { createAccount, createSpaceNode, createUser } from '../helpers/seed';

const app = buildTestApp();
const request = createRequest(app, '10.75');
const workspaceConfig = config.workspace;
const operators = config.administration.operatorAccountIds;
afterEach(() => {
  config.workspace = workspaceConfig;
  config.administration.operatorAccountIds = operators;
});
afterAll(() => app.close());

type Headers = Record<string, string>;

const setup = async () => {
  const { workspaceId, people } = await createTeam([
    'owner',
    'admin',
    'collaborator',
    'guest',
  ] as const);
  const account = await createAccount({ name: 'Another collaborator' });
  const user = await createUser({
    workspaceId,
    account,
    role: 'collaborator',
  });
  const other = {
    account,
    userId: user.id,
    headers: await signIn(account.id),
  };
  const base = `/client/v1/workspaces/${workspaceId}`;
  const url = `${base}/space-creation`;
  return {
    workspaceId,
    base,
    url,
    ...people,
    other,
    choose: (userId: string, headers = people.owner.headers, status?: number) =>
      request(headers, 'PUT', `${url}/people/${userId}`, undefined, status),
    remove: (userId: string, headers = people.owner.headers, status?: number) =>
      request(headers, 'DELETE', `${url}/people/${userId}`, undefined, status),
    mode: (mode: string, headers = people.owner.headers, status?: number) =>
      request(headers, 'PUT', url, { mode }, status),
    read: async (headers = people.owner.headers) =>
      (await request(headers, 'GET', url)).json() as SpaceCreationOutput,
    role: (userId: string, role: string) =>
      request(people.owner.headers, 'PATCH', `${base}/users/${userId}/role`, {
        role,
      }),
  };
};
type Setup = Awaited<ReturnType<typeof setup>>;

/** What the app is told, and what happens when it creates one regardless. */
const creates = async (
  f: Setup,
  person: { userId: string; headers: Headers }
) => {
  const told = (
    await request(person.headers, 'GET', `${f.base}/creation-capabilities`)
  ).json().createSpace as boolean;
  const ydoc = new YDoc();
  ydoc.update(getNodeModel('space').attributesSchema, {
    type: 'space',
    name: 'New',
    visibility: 'private',
    collaborators: { [person.userId]: 'admin' },
  });
  const nodeId = generateId(IdType.Space);
  const createdAt = new Date().toISOString();
  const status = (
    await request(person.headers, 'POST', `${f.base}/mutations`, {
      mutations: [
        {
          id: generateId(IdType.Mutation),
          type: 'node.create',
          createdAt,
          data: {
            nodeId,
            updateId: generateId(IdType.Update),
            createdAt,
            data: ydoc.getEncodedState(),
          },
        },
      ],
    })
  ).json().results[0].status;
  const stored = await database
    .selectFrom('nodes')
    .select('id')
    .where('id', '=', nodeId)
    .executeTakeFirst();
  expect(status).toBe(told ? MutationStatus.CREATED : MutationStatus.FORBIDDEN);
  expect(!!stored).toBe(told);
  return told;
};

const everyone = async (f: Setup) => ({
  owner: await creates(f, f.owner),
  admin: await creates(f, f.admin),
  chosen: await creates(f, f.collaborator),
  other: await creates(f, f.other),
  guest: await creates(f, f.guest),
});

const chosenIds = async (f: Setup) =>
  (await f.read()).people.map((person) => person.userId);

it('lets members, chosen people or administrators create spaces', async () => {
  const f = await setup();
  await f.choose(f.collaborator.userId);
  const all = { owner: true, admin: true, chosen: true, other: true };
  expect(await everyone(f)).toEqual({ ...all, guest: false });
  await f.mode('selected');
  expect(await everyone(f)).toEqual({ ...all, other: false, guest: false });
  await f.mode('admins');
  expect(await everyone(f)).toEqual({
    ...all,
    chosen: false,
    other: false,
    guest: false,
  });
  // The list is kept for when it applies again.
  await f.mode('selected');
  expect(await creates(f, f.collaborator)).toBe(true);
  await f.remove(f.collaborator.userId);
  expect(await creates(f, f.collaborator)).toBe(false);
});

it('gives nothing besides the creation of spaces', async () => {
  const f = await setup();
  await f.mode('selected');
  await f.choose(f.collaborator.userId);
  const { headers } = f.collaborator;
  await request(headers, 'GET', f.url, undefined, 403);
  await f.mode('members', headers, 403);
  await f.choose(f.other.userId, headers, 403);
  await f.remove(f.collaborator.userId, headers, 403);
  await request(headers, 'GET', `${f.base}/access/people`, undefined, 403);
  expect(await chosenIds(f)).toEqual([f.collaborator.userId]);
});

it('is managed by owners and administrators of that workspace only', async () => {
  const f = await setup();
  const elsewhere = await setup();
  await f.choose(f.collaborator.userId, f.admin.headers);
  await f.mode('selected', f.admin.headers);
  for (const { headers } of [f.other, f.guest, elsewhere.owner]) {
    for (const [method, url, payload] of [
      ['GET', f.url, undefined],
      ['PUT', f.url, { mode: 'members' }],
      ['PUT', `${f.url}/people/${f.other.userId}`, undefined],
      ['DELETE', `${f.url}/people/${f.collaborator.userId}`, undefined],
    ] as const) {
      const response = await app.inject({ method, url, headers, payload });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.statusCode).toBeLessThan(500);
      expect(response.body).not.toContain(f.collaborator.account.email);
    }
  }
  // Nor can another workspace's administrator reach across with their own.
  await elsewhere.remove(f.collaborator.userId);
  await elsewhere.choose(f.other.userId, undefined, 404);
  expect(await f.read()).toMatchObject({
    mode: 'selected',
    people: [{ userId: f.collaborator.userId }],
  });
});

it('offers and accepts active collaborators only', async () => {
  const f = await setup();
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Suspended })
    .where('id', '=', f.other.account.id)
    .execute();
  expect(await f.read()).toEqual({
    mode: 'members',
    serverPolicy: 'members',
    people: [],
    candidates: [
      {
        userId: f.collaborator.userId,
        name: expect.any(String),
        email: f.collaborator.account.email,
      },
    ],
  });
  for (const { userId } of [f.owner, f.admin, f.guest, f.other])
    await f.choose(userId, undefined, 400);
  await f.choose(generateId(IdType.User), undefined, 404);
  await f.role(f.collaborator.userId, 'none');
  await f.choose(f.collaborator.userId, undefined, 404);
  expect(await f.read()).toMatchObject({ people: [], candidates: [] });
});

it.each(['guest', 'none', 'admin'])(
  'ends the permission when the role becomes %s, for good',
  async (role) => {
    const f = await setup();
    await f.mode('selected');
    await f.choose(f.collaborator.userId);
    const entries = await recordedBy(() => f.role(f.collaborator.userId, role));
    expect(entries).toContainEqual(
      expect.objectContaining({
        kind: 'space_creation',
        action: 'removed',
        actor_account_id: f.owner.account.id,
        subject_id: f.collaborator.userId,
      })
    );
    await f.role(f.collaborator.userId, 'collaborator');
    expect(await chosenIds(f)).toEqual([]);
    expect(await creates(f, f.collaborator)).toBe(false);
  }
);

it('waits while an account is suspended and can be removed meanwhile', async () => {
  const f = await setup();
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  await f.mode('selected');
  await f.choose(f.collaborator.userId);
  await f.choose(f.other.userId);
  for (const { account } of [f.collaborator, f.other])
    expect(
      await suspendAccount({ accountId: account.id, actorId: operator.id })
    ).toMatchObject({ type: 'success' });
  expect((await f.read()).people.map((person) => person.suspended)).toEqual([
    true,
    true,
  ]);
  const refused = await app.inject({
    method: 'GET',
    url: `${f.base}/creation-capabilities`,
    headers: f.collaborator.headers,
  });
  expect(refused.statusCode).toBe(401);
  await f.remove(f.other.userId);
  for (const { account } of [f.collaborator, f.other])
    await resumeAccount({ accountId: account.id, actorId: operator.id });
  const back = async (person: Setup['other']) =>
    creates(f, { ...person, headers: await signIn(person.account.id) });
  expect(await back(f.collaborator)).toBe(true);
  expect(await back(f.other)).toBe(false);
});

it("never goes beyond the server's own policy, and says so", async () => {
  const f = await setup();
  await f.mode('selected');
  await f.choose(f.collaborator.userId);
  await f.choose(f.other.userId);
  config.workspace = { ...workspaceConfig, spaceCreation: 'admins' };
  expect(await everyone(f)).toEqual({
    owner: true,
    admin: true,
    chosen: false,
    other: false,
    guest: false,
  });
  expect(await f.read()).toMatchObject({
    serverPolicy: 'admins',
    people: [{ blockedByServer: true }, { blockedByServer: true }],
  });
  config.workspace = {
    ...workspaceConfig,
    spaceCreation: 'allowlist',
    allowedSpaceCreatorUserIds: [f.collaborator.userId, f.guest.userId],
  };
  expect(await everyone(f)).toEqual({
    owner: false,
    admin: false,
    chosen: true,
    other: false,
    guest: false,
  });
  const blocked = (await f.read()).people.filter((one) => one.blockedByServer);
  expect(blocked.map((one) => one.userId)).toEqual([f.other.userId]);
});

it('holds an Agent key to what its owner may do', async () => {
  const f = await setup();
  await f.mode('selected');
  await f.choose(f.collaborator.userId);
  const issue = async (person: Setup['other'], allowSpaceCreation: boolean) => {
    const space = await createSpaceNode({
      workspaceId: f.workspaceId,
      userId: person.userId,
    });
    const response = await request(
      person.headers,
      'POST',
      '/client/v1/accounts/agent-keys',
      {
        name: 'Helper',
        workspaceId: f.workspaceId,
        scopes: { [space]: 'write' },
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        allowSpaceCreation,
      }
    );
    return { authorization: `Bearer ${response.json().token}` };
  };
  const create = async (headers: Headers) =>
    (
      await app.inject({
        method: 'POST',
        url: `/agent/v1/workspaces/${f.workspaceId}/spaces`,
        headers,
        payload: { name: 'By an Agent' },
      })
    ).statusCode;
  const chosen = await issue(f.collaborator, true);
  expect(await create(chosen)).toBeLessThan(300);
  expect(await create(await issue(f.collaborator, false))).toBe(403);
  expect(await create(await issue(f.other, true))).toBe(403);
  await f.remove(f.collaborator.userId);
  expect(await create(chosen)).toBe(403);
});

it('records who allowed whom, and each change of the setting', async () => {
  const f = await setup();
  const by = {
    actor_type: 'account',
    actor_account_id: f.admin.account.id,
    workspace_id: f.workspaceId,
  };
  const grant = {
    ...by,
    kind: 'space_creation',
    subject_type: 'user',
    subject_id: f.collaborator.userId,
    subject_account_id: f.collaborator.account.id,
    target_type: 'workspace',
    target_id: f.workspaceId,
  };
  const { headers } = f.admin;
  const { userId } = f.collaborator;
  const one = (entry: object) => [expect.objectContaining(entry)];
  expect(await recordedBy(() => f.choose(userId, headers))).toEqual(
    one({ ...grant, action: 'added', after: { allowSpaceCreation: true } })
  );
  expect(await recordedBy(() => f.choose(userId, headers))).toEqual([]);
  expect(await recordedBy(() => f.remove(userId, headers))).toEqual(
    one({ ...grant, action: 'removed', before: { allowSpaceCreation: true } })
  );
  expect(await recordedBy(() => f.remove(userId, headers))).toEqual([]);
  expect(await recordedBy(() => f.mode('admins', headers))).toEqual(
    one({
      ...by,
      kind: 'workspace_policy',
      after: expect.objectContaining({
        spaceCreationAdminsOnly: true,
        spaceCreationSelected: false,
      }),
    })
  );
  expect(await recordedBy(() => f.mode('selected', headers))).toEqual(
    one({
      kind: 'workspace_policy',
      before: expect.objectContaining({ spaceCreationSelected: false }),
      after: expect.objectContaining({ spaceCreationSelected: true }),
    })
  );
  expect(await recordedBy(() => f.mode('selected', headers))).toEqual([]);
});

it('shows who can create spaces in the access review', async () => {
  const f = await setup();
  await f.mode('selected');
  await f.choose(f.collaborator.userId);
  const able = async () =>
    (
      (await request(f.owner.headers, 'GET', `${f.base}/access/people`)).json()
        .people as AccessPerson[]
    )
      .filter((person) => person.canCreateSpaces)
      .map((person) => person.userId)
      .sort();
  const { owner, admin, collaborator } = f;
  const ids = [owner, admin, collaborator].map((person) => person.userId);
  expect(await able()).toEqual(ids.sort());
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Suspended })
    .where('id', '=', collaborator.account.id)
    .execute();
  expect(await able()).toEqual([owner.userId, admin.userId].sort());
});

it('keeps answering older apps in the form they know', async () => {
  const f = await setup();
  const policy = `${f.base}/space-creation-policy`;
  const read = async () =>
    spaceCreationPolicyOutputSchema.parse(
      (await request(f.owner.headers, 'GET', policy)).json()
    );
  await f.choose(f.collaborator.userId);
  await f.mode('selected');
  expect(await read()).toEqual({ adminsOnly: true, serverPolicy: 'members' });
  await request(f.owner.headers, 'PUT', policy, { adminsOnly: false });
  expect((await f.read()).mode).toBe('members');
  await request(f.owner.headers, 'PUT', policy, { adminsOnly: true });
  expect(await f.read()).toMatchObject({
    mode: 'admins',
    people: [{ userId: f.collaborator.userId }],
  });
});

it('handles changes made at the same moment', async () => {
  const f = await setup();
  await f.mode('selected');
  const { userId } = f.collaborator;
  const both = await recordedBy(() =>
    Promise.all([
      f.choose(userId),
      f.choose(userId, f.admin.headers),
      f.choose(f.other.userId, f.admin.headers),
      f.mode('admins'),
      f.mode('selected', f.admin.headers),
    ])
  );
  expect(both.filter((entry) => entry.kind === 'space_creation')).toHaveLength(
    2
  );
  expect((await chosenIds(f)).sort()).toEqual([userId, f.other.userId].sort());
  // A role change and a grant: whichever is first, no guest stays chosen.
  await f.remove(userId);
  for (let round = 0; round < 5; round++) {
    await Promise.all([
      f.role(userId, 'guest'),
      app.inject({
        method: 'PUT',
        url: `${f.url}/people/${userId}`,
        headers: f.admin.headers,
      }),
    ]);
    expect(await chosenIds(f)).toEqual([f.other.userId]);
    await f.role(userId, 'collaborator');
  }
});

it('refuses a creation that waited for the removal', async () => {
  const f = await setup();
  await f.mode('selected');
  await f.choose(f.collaborator.userId);
  const context = {
    id: f.workspaceId,
    user: {
      id: f.collaborator.userId,
      accountId: f.collaborator.account.id,
      role: 'collaborator',
    },
  } as Parameters<typeof canCreateSpace>[0];
  let creation: Promise<boolean> | undefined;
  await database.transaction().execute(async (tx) => {
    await tx
      .selectFrom('workspaces')
      .select('id')
      .where('id', '=', f.workspaceId)
      .forUpdate()
      .execute();
    creation = database
      .transaction()
      .execute((other) => canCreateSpace(context, other));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await tx
      .deleteFrom('workspace_space_creators')
      .where('user_id', '=', f.collaborator.userId)
      .execute();
  });
  expect(await creation).toBe(false);
});
