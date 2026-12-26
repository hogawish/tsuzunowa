import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

import {
  AccountStatus,
  generateId,
  getNodeModel,
  IdType,
  type NodeAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { workspaceCleanHandler } from '@colanode/server/jobs/workspace-clean';
import {
  expireAccessHistory,
  recordServerOperators,
} from '@colanode/server/lib/access-monitor/retention';
import { suspendAccount } from '@colanode/server/lib/account-suspension';
import { runAsActor } from '@colanode/server/lib/change-actor';
import { config } from '@colanode/server/lib/config';
import { createNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import {
  createRequest,
  createTeam,
  recordedBy,
  signIn,
  watch,
} from '../helpers/access';
import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createPageNode,
  createSpaceNode,
} from '../helpers/seed';

const app = buildTestApp();
const request = createRequest(app, '10.60');
const operators = config.administration.operatorAccountIds;
const creation = config.workspace.creation;
beforeAll(() => {
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
});
afterEach(() => {
  config.administration.operatorAccountIds = operators;
  config.workspace.creation = creation;
});
afterAll(() => app.close());

const expiresAt = () => new Date(Date.now() + 3_600_000).toISOString();
const newEmail = () => `new-${generateId(IdType.Account)}@example.com`;
const by = (accountId: string) => ({
  actor_type: 'account',
  actor_account_id: accountId,
});
const entry = (value: object) => expect.objectContaining(value);

const setup = async () => {
  const team = await createTeam(['owner', 'collaborator', 'guest'] as const);
  const { owner, collaborator, guest } = team.people;
  const place = { workspaceId: team.workspaceId, userId: owner.userId };
  const space = await createSpaceNode(place);
  const page = await createPageNode({
    ...place,
    rootId: space,
    parentId: space,
  });
  return {
    workspaceId: team.workspaceId,
    base: `/client/v1/workspaces/${team.workspaceId}`,
    owner,
    member: collaborator,
    guest,
    place,
    space,
    page,
  };
};

const mutate = (
  headers: Record<string, string>,
  base: string,
  mutation: object
) =>
  request(headers, 'POST', `${base}/mutations`, { mutations: [mutation] }).then(
    (response) => {
      const status = response.json().results[0].status;
      expect(status).toBeLessThan(300);
    }
  );

const updateMutation = async (
  nodeId: string,
  change: (attributes: NodeAttributes) => NodeAttributes
) => {
  const updates = await database
    .selectFrom('node_updates')
    .select('data')
    .where('node_id', '=', nodeId)
    .orderBy('revision')
    .execute();
  const doc = new YDoc();
  for (const { data } of updates) doc.applyUpdate(data);
  const attributes = doc.getObject<NodeAttributes>();
  const update = doc.update(
    getNodeModel(attributes.type).attributesSchema,
    change(attributes)
  );
  const now = new Date().toISOString();
  return {
    id: generateId(IdType.Mutation),
    createdAt: now,
    type: 'node.update',
    data: {
      nodeId,
      updateId: generateId(IdType.Update),
      data: encodeState(update!),
      createdAt: now,
    },
  };
};

it('records a workspace role changed by an administrator', async () => {
  const f = await setup();
  expect(
    await recordedBy(() =>
      request(
        f.owner.headers,
        'PATCH',
        `${f.base}/users/${f.member.userId}/role`,
        {
          role: 'admin',
        }
      )
    )
  ).toEqual([
    {
      ...by(f.owner.account.id),
      actor_key_id: null,
      actor_source: null,
      workspace_id: f.workspaceId,
      kind: 'workspace_role',
      action: 'changed',
      subject_type: 'user',
      subject_id: f.member.userId,
      subject_account_id: f.member.account.id,
      target_type: 'workspace',
      target_id: f.workspaceId,
      before: { role: 'collaborator' },
      after: { role: 'admin' },
      reason: null,
    },
  ]);
  // Being removed ends the access, though the membership row remains.
  expect(
    await recordedBy(() =>
      request(
        f.owner.headers,
        'PATCH',
        `${f.base}/users/${f.guest.userId}/role`,
        {
          role: 'none',
        }
      )
    )
  ).toEqual([
    entry({ action: 'removed', before: { role: 'guest' }, after: null }),
  ]);
});

it('leaves nothing when the change is refused or fails', async () => {
  const f = await setup();
  expect(
    await recordedBy(() =>
      request(
        f.member.headers,
        'PATCH',
        `${f.base}/users/${f.guest.userId}/role`,
        { role: 'admin' },
        403
      )
    )
  ).toEqual([]);
  expect(
    await recordedBy(() =>
      database
        .transaction()
        .execute(async (trx) => {
          await trx
            .updateTable('users')
            .set({ role: 'admin' })
            .where('id', '=', f.guest.userId)
            .execute();
          throw new Error('stop');
        })
        .catch(() => undefined)
    )
  ).toEqual([]);
});

it('records a workspace invitation, and the account made for it', async () => {
  const f = await setup();
  const email = newEmail();
  expect(
    await recordedBy(() =>
      request(f.owner.headers, 'POST', `${f.base}/users`, {
        users: [{ email, role: 'guest' }],
      })
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      kind: 'account_status',
      after: { status: 'invited' },
    }),
    entry({
      ...by(f.owner.account.id),
      kind: 'workspace_role',
      action: 'added',
      after: { role: 'guest' },
    }),
  ]);
});

it('records registration, and the personal workspace made on sign-in', async () => {
  const email = newEmail();
  const entries = await recordedBy(async () => {
    const response = await request(
      {},
      'POST',
      '/client/v1/auth/email/register',
      { email, name: 'Newcomer', password: 'ValidPass123!' }
    );
    watch(response.json().account.id);
  });
  expect(entries[0]).toMatchObject({
    actor_type: 'server',
    actor_source: 'sign-in',
    kind: 'account_status',
    after: { status: 'active' },
  });
  expect(entries.every((row) => row.actor_type === 'server')).toBe(true);
});

it('records approval of an account', async () => {
  const operator = await createAccount();
  const waiting = await createAccount({ status: AccountStatus.Unverified });
  config.administration.operatorAccountIds = [operator.id];
  const verification = config.account.verificationType;
  config.account.verificationType = 'manual';
  try {
    expect(
      await recordedBy(async () =>
        request(
          await signIn(operator.id),
          'POST',
          `/client/v1/accounts/server-administration/account-approvals/${waiting.id}/approve`
        )
      )
    ).toEqual([
      entry({
        ...by(operator.id),
        kind: 'account_status',
        subject_id: waiting.id,
        before: { status: 'unverified' },
        after: { status: 'active' },
      }),
    ]);
  } finally {
    config.account.verificationType = verification;
  }
});

it('records suspending and resuming an account, and the keys that end', async () => {
  const f = await setup();
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const headers = await signIn(operator.id);
  const space = await createSpaceNode({
    workspaceId: f.workspaceId,
    userId: f.member.userId,
  });
  const key = (
    await request(f.member.headers, 'POST', '/client/v1/accounts/agent-keys', {
      workspaceId: f.workspaceId,
      name: 'Helper',
      expiresAt: expiresAt(),
      scopes: { [space]: 'read' },
    })
  ).json().id as string;
  const accounts = `/client/v1/accounts/server-administration/accounts/${f.member.account.id}`;
  const status = (before: string, after: string) =>
    entry({
      kind: 'account_status',
      action: 'changed',
      subject_id: f.member.account.id,
      before: { status: before },
      after: { status: after },
    });

  const suspended = await recordedBy(() =>
    request(headers, 'POST', `${accounts}/suspend`, {})
  );
  expect(suspended).toHaveLength(2);
  expect(suspended).toEqual(
    expect.arrayContaining([
      status('active', 'suspended'),
      entry({
        kind: 'agent_key',
        action: 'removed',
        subject_id: key,
        workspace_id: f.workspaceId,
      }),
    ])
  );
  for (const row of suspended) expect(row).toMatchObject(by(operator.id));

  // Asking again changes nothing, and neither does a refusal.
  expect(
    await recordedBy(async () => {
      await request(headers, 'POST', `${accounts}/suspend`, {});
      await request(f.owner.headers, 'POST', `${accounts}/resume`, {}, 403);
    })
  ).toEqual([]);

  const resumed = await recordedBy(() =>
    request(headers, 'POST', `${accounts}/resume`, {})
  );
  expect(resumed).toEqual([status('suspended', 'active')]);
  expect(resumed[0]).toMatchObject(by(operator.id));

  // As the command that is used after restoring a backup does it.
  const applied = await recordedBy(() =>
    runAsActor({ type: 'server', source: 'account-suspensions' }, () =>
      suspendAccount({ accountId: f.member.account.id, actorId: null })
    )
  );
  expect(applied).toEqual([status('active', 'suspended')]);
  expect(applied[0]).toMatchObject({
    actor_type: 'server',
    actor_source: 'account-suspensions',
  });
});

it('records what a returning member gets back or loses', async () => {
  const f = await setup();
  const { userId } = f.member;
  await request(f.owner.headers, 'PATCH', `${f.base}/users/${userId}/role`, {
    role: 'none',
  });
  const space = generateId(IdType.Space);
  await createNode({
    ...f.place,
    nodeId: space,
    rootId: space,
    attributes: {
      type: 'space',
      name: 'Shared space',
      visibility: 'private',
      collaborators: { [f.owner.userId]: 'admin', [userId]: 'editor' },
    },
  });
  await database
    .insertInto('page_shares')
    .values({ page_id: f.page, viewer_id: userId })
    .execute();
  const setRole = (role: string, extra: object = {}) =>
    recordedBy(() =>
      request(f.owner.headers, 'PATCH', `${f.base}/users/${userId}/role`, {
        role,
        ...extra,
      })
    );
  const role = (action: string) =>
    entry({
      ...by(f.owner.account.id),
      kind: 'workspace_role',
      action,
      subject_id: userId,
    });

  expect(await setRole('collaborator', { restoreAccess: true })).toEqual([
    role('added'),
  ]);
  expect(await setRole('none')).toEqual([role('removed')]);
  const fresh = await setRole('collaborator');
  expect(fresh).toHaveLength(3);
  expect(fresh).toEqual(
    expect.arrayContaining([
      role('added'),
      entry({
        ...by(f.owner.account.id),
        kind: 'space_access',
        action: 'removed',
        subject_id: userId,
        target_id: space,
        before: { role: 'editor' },
      }),
      entry({
        ...by(f.owner.account.id),
        kind: 'page_share',
        action: 'removed',
        subject_id: userId,
        target_id: f.page,
      }),
    ])
  );
});

it('records making and deleting a workspace, and the cleanup after it', async () => {
  const account = await createAccount();
  const headers = await signIn(account.id);
  let workspaceId = '';
  const made = await recordedBy(async () => {
    const response = await request(headers, 'POST', '/client/v1/workspaces', {
      name: 'New workspace',
    });
    workspaceId = watch(response.json().id);
  });
  expect(made).toEqual(
    expect.arrayContaining([
      entry({ ...by(account.id), kind: 'workspace_policy', action: 'added' }),
      entry({
        ...by(account.id),
        kind: 'workspace_role',
        after: { role: 'owner' },
      }),
      entry({
        ...by(account.id),
        kind: 'space_access',
        target_type: 'space',
        after: { role: 'admin' },
      }),
    ])
  );
  expect(
    await recordedBy(() =>
      request(headers, 'DELETE', `/client/v1/workspaces/${workspaceId}`)
    )
  ).toEqual(
    expect.arrayContaining([
      entry({ ...by(account.id), kind: 'workspace_policy', action: 'removed' }),
    ])
  );
  const cleaned = await recordedBy(() =>
    runAsActor({ type: 'server', source: 'workspace.clean' }, () =>
      workspaceCleanHandler({ type: 'workspace.clean', workspaceId })
    )
  );
  expect(cleaned).toEqual(
    expect.arrayContaining([
      entry({ kind: 'workspace_role', action: 'removed' }),
      entry({ kind: 'space_access', action: 'removed' }),
    ])
  );
  expect(new Set(cleaned.map((row) => row.actor_source))).toEqual(
    new Set(['workspace.clean'])
  );
});

it('records who may open a space or chat when it is made, changed and deleted', async () => {
  const f = await setup();
  const space = generateId(IdType.Space);
  expect(
    await recordedBy(() =>
      mutate(
        f.owner.headers,
        f.base,
        buildCreateNodeMutation({
          nodeId: space,
          attributes: {
            type: 'space',
            name: 'Synced space',
            visibility: 'private',
            collaborators: { [f.owner.userId]: 'admin' },
          },
        })
      )
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      kind: 'space_access',
      action: 'added',
      subject_id: f.owner.userId,
      target_type: 'space',
      target_id: space,
      after: { role: 'admin' },
    }),
  ]);

  const setMember = (role: 'viewer' | 'editor' | null) =>
    recordedBy(async () =>
      mutate(
        f.owner.headers,
        f.base,
        await updateMutation(space, (attributes) => {
          if (attributes.type !== 'space') throw new Error('not a space');
          const { [f.member.userId]: _, ...others } = attributes.collaborators;
          return {
            ...attributes,
            collaborators: role
              ? { ...others, [f.member.userId]: role }
              : others,
          };
        })
      )
    );
  const change = { kind: 'space_access', subject_id: f.member.userId };
  expect(await setMember('viewer')).toEqual([
    entry({ ...change, before: null, after: { role: 'viewer' } }),
  ]);
  expect(await setMember('editor')).toEqual([
    entry({ ...change, before: { role: 'viewer' }, after: { role: 'editor' } }),
  ]);
  expect(await setMember(null)).toEqual([
    entry({ ...change, before: { role: 'editor' }, after: null }),
  ]);
  expect(
    await recordedBy(async () =>
      mutate(
        f.owner.headers,
        f.base,
        await updateMutation(space, (attributes) => ({
          ...attributes,
          name: 'Renamed',
        }))
      )
    )
  ).toEqual([]);

  const now = new Date().toISOString();
  expect(
    await recordedBy(() =>
      mutate(f.owner.headers, f.base, {
        id: generateId(IdType.Mutation),
        createdAt: now,
        type: 'node.delete',
        data: { nodeId: space, rootId: space, deletedAt: now },
      })
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      kind: 'space_access',
      action: 'removed',
      before: { role: 'admin' },
    }),
  ]);

  const chat = generateId(IdType.Chat);
  expect(
    await recordedBy(() =>
      runAsActor({ type: 'account', accountId: f.owner.account.id }, () =>
        createNode({
          ...f.place,
          nodeId: chat,
          rootId: chat,
          attributes: {
            type: 'chat',
            collaborators: {
              [f.owner.userId]: 'admin',
              [f.member.userId]: 'admin',
            },
          },
        })
      )
    )
  ).toEqual([
    entry({ kind: 'space_access', target_type: 'chat', action: 'added' }),
    entry({ kind: 'space_access', target_type: 'chat', action: 'added' }),
  ]);
});

it('records a page moving to another place', async () => {
  const f = await setup();
  const parent = await createPageNode({
    ...f.place,
    rootId: f.space,
    parentId: f.space,
  });
  expect(
    await recordedBy(() =>
      runAsActor({ type: 'account', accountId: f.owner.account.id }, () =>
        database.transaction().execute((trx) =>
          sql`update nodes set attributes =
            jsonb_set(attributes, '{parentId}', to_jsonb(${parent}::text))
            where id = ${f.page}`.execute(trx)
        )
      )
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      kind: 'location',
      target_id: f.page,
      before: { parentId: f.space, spaceId: f.space },
      after: { parentId: parent, spaceId: f.space },
    }),
  ]);
});

it('records sharing a page, changing the role, and ending it', async () => {
  const f = await setup();
  const viewers = `${f.base}/page-shares/${f.page}/viewers`;
  const share = (payload: object) =>
    recordedBy(() => request(f.owner.headers, 'PUT', viewers, payload));
  const change = {
    ...by(f.owner.account.id),
    workspace_id: f.workspaceId,
    kind: 'page_share',
    subject_id: f.guest.userId,
    target_id: f.page,
  };
  const viewerId = f.guest.userId;
  const viewer = { role: 'viewer', includesFolders: false };
  const editor = { role: 'editor', includesFolders: false };
  expect(await share({ viewerId, enabled: true })).toEqual([
    entry({ ...change, action: 'added', before: null, after: viewer }),
  ]);
  expect(await share({ viewerId, enabled: true })).toEqual([]);
  expect(await share({ viewerId, enabled: true, role: 'editor' })).toEqual([
    entry({ ...change, action: 'changed', before: viewer, after: editor }),
  ]);

  const subject = { kind: 'viewer', viewerId };
  const preview = await request(
    f.owner.headers,
    'POST',
    `${f.base}/page-shares/${f.page}/folder-descendants/preview`,
    { subject }
  );
  expect(
    await share({
      viewerId,
      enabled: true,
      includeFolderDescendants: true,
      previewToken: preview.json().previewToken,
    })
  ).toEqual([
    entry({ ...change, after: { role: 'editor', includesFolders: true } }),
  ]);
  expect(await share({ viewerId, enabled: false })).toEqual([
    entry({ ...change, action: 'removed', after: null }),
  ]);
});

it('records shares that end because the page was deleted', async () => {
  const f = await setup();
  const child = await createPageNode({
    ...f.place,
    rootId: f.space,
    parentId: f.page,
  });
  for (const id of [f.page, child])
    await request(
      f.owner.headers,
      'PUT',
      `${f.base}/page-shares/${id}/viewers`,
      { viewerId: f.guest.userId, enabled: true }
    );
  const now = new Date().toISOString();
  expect(
    await recordedBy(() =>
      mutate(f.owner.headers, f.base, {
        id: generateId(IdType.Mutation),
        createdAt: now,
        type: 'node.delete',
        data: { nodeId: f.page, rootId: f.space, deletedAt: now },
      })
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      workspace_id: f.workspaceId,
      kind: 'page_share',
      action: 'removed',
      target_id: f.page,
    }),
  ]);
  // Pages inside it are deleted by a job, for the person who deleted it.
  expect(
    await recordedBy(() =>
      runAsActor(
        { type: 'server', source: 'node.clean', userId: f.owner.userId },
        () =>
          nodeCleanHandler({
            type: 'node.clean',
            nodeId: f.page,
            parentId: null,
            workspaceId: f.workspaceId,
            userId: f.owner.userId,
          })
      )
    )
  ).toEqual([
    entry({
      actor_type: 'server',
      actor_source: 'node.clean',
      actor_account_id: f.owner.account.id,
      workspace_id: f.workspaceId,
      kind: 'page_share',
      action: 'removed',
      target_id: child,
    }),
  ]);
});

it.each(['page', 'space'] as const)(
  'records inviting to a %s, canceling, and accepting',
  async (target) => {
    const f = await setup();
    const invitee = await createAccount();
    const url =
      target === 'page'
        ? `${f.base}/page-shares/${f.page}/invitations`
        : `${f.base}/space-invitations/${f.space}`;
    let token = '';
    const invite = () =>
      recordedBy(async () => {
        const response = await request(f.owner.headers, 'POST', url, {
          email: invitee.email,
          role: 'editor',
        });
        token = response.json().token;
      });
    const invitation = {
      ...by(f.owner.account.id),
      workspace_id: f.workspaceId,
      kind: `${target}_invitation`,
      subject_type: 'email',
      subject_id: invitee.email,
      target_id: target === 'page' ? f.page : f.space,
    };
    const invited = await invite();
    expect(invited).toEqual([
      entry({
        ...invitation,
        action: 'added',
        after: { role: 'editor', expiresAt: expect.any(String) },
      }),
    ]);
    expect(JSON.stringify(invited)).not.toContain(token);
    expect(
      await recordedBy(() =>
        request(f.owner.headers, 'DELETE', url, { email: invitee.email })
      )
    ).toEqual([entry({ ...invitation, action: 'removed' })]);

    await invite();
    const accepted = await recordedBy(async () =>
      request(
        await signIn(invitee.id),
        'POST',
        `/client/v1/workspaces/${target}-invitations/accept`,
        { token }
      )
    );
    expect(accepted).toHaveLength(3);
    expect(accepted).toEqual(
      expect.arrayContaining([
        entry({
          ...by(invitee.id),
          kind: 'workspace_role',
          after: { role: 'guest' },
        }),
        entry({
          ...by(invitee.id),
          kind: target === 'page' ? 'page_share' : 'space_access',
          subject_account_id: invitee.id,
          after: expect.objectContaining({ role: 'editor' }),
        }),
        entry({
          ...by(invitee.id),
          kind: `${target}_invitation`,
          action: 'removed',
        }),
      ])
    );
  }
);

it('records groups, their members, and what they may open', async () => {
  const f = await setup();
  let groupId = '';
  const manage = (payload: object) =>
    recordedBy(async () => {
      const response = await request(
        f.owner.headers,
        'POST',
        `${f.base}/groups/manage`,
        payload
      );
      groupId = response.json().groupId ?? groupId;
    });
  const change = { ...by(f.owner.account.id), workspace_id: f.workspaceId };
  expect(
    await manage({ action: 'create', name: 'Reviewers', description: '' })
  ).toEqual([
    entry({ ...change, kind: 'group', after: { name: 'Reviewers' } }),
  ]);
  expect(
    await manage({
      action: 'update',
      groupId,
      name: 'Readers',
      description: '',
    })
  ).toEqual([
    entry({
      ...change,
      kind: 'group',
      before: { name: 'Reviewers' },
      after: { name: 'Readers' },
    }),
  ]);
  const member = { groupId, targetUserId: f.member.userId };
  const joined = {
    ...change,
    kind: 'group_member',
    subject_id: f.member.userId,
    target_id: groupId,
  };
  expect(await manage({ action: 'member.add', ...member })).toEqual([
    entry({ ...joined, action: 'added' }),
  ]);
  expect(await manage({ action: 'member.remove', ...member })).toEqual([
    entry({ ...joined, action: 'removed' }),
  ]);
  await manage({ action: 'member.add', ...member });
  for (const [type, targetId] of [
    ['space', f.space],
    ['page', f.page],
  ] as const) {
    const access = {
      ...change,
      kind: 'group_access',
      subject_id: groupId,
      target_type: type,
      target_id: targetId,
    };
    const viewer = { role: 'viewer', includesFolders: false };
    const editor = { role: 'editor', includesFolders: false };
    expect(
      await manage({ action: 'grant.set', groupId, targetId, role: 'viewer' })
    ).toEqual([entry({ ...access, before: null, after: viewer })]);
    expect(
      await manage({ action: 'grant.set', groupId, targetId, role: 'editor' })
    ).toEqual([entry({ ...access, before: viewer, after: editor })]);
    expect(await manage({ action: 'grant.remove', groupId, targetId })).toEqual(
      [entry({ ...access, action: 'removed', before: editor })]
    );
  }
  await manage({
    action: 'grant.set',
    groupId,
    targetId: f.page,
    role: 'viewer',
  });
  const deleted = await manage({ action: 'delete', groupId });
  expect(deleted).toHaveLength(3);
  expect(deleted).toEqual(
    expect.arrayContaining([
      entry({ ...change, kind: 'group', action: 'removed' }),
      entry({ ...change, kind: 'group_member', action: 'removed' }),
      entry({ ...change, kind: 'group_access', action: 'removed' }),
    ])
  );
});

it('records Agent keys, and what is made with them', async () => {
  const f = await setup();
  const keys = '/client/v1/accounts/agent-keys';
  const operator = await createAccount();
  config.administration.operatorAccountIds = [f.owner.account.id, operator.id];
  let key: { id: string; token: string } | undefined;
  const issued = await recordedBy(async () => {
    const response = await request(f.owner.headers, 'POST', keys, {
      workspaceId: f.workspaceId,
      name: 'Helper',
      expiresAt: expiresAt(),
      scopes: { [f.space]: 'read' },
      allowWorkspaceCreation: true,
      allowSpaceCreation: true,
    });
    key = response.json();
  });
  const about = {
    ...by(f.owner.account.id),
    kind: 'agent_key',
    subject_id: key!.id,
  };
  expect(issued).toHaveLength(2);
  expect(issued).toEqual(
    expect.arrayContaining([
      entry({
        ...about,
        workspace_id: f.workspaceId,
        action: 'added',
        after: expect.objectContaining({
          name: 'Helper',
          scopes: { [f.space]: 'read' },
        }),
      }),
      entry({
        ...about,
        workspace_id: null,
        after: expect.objectContaining({ allowWorkspaceCreation: true }),
      }),
    ])
  );
  expect(JSON.stringify(issued)).not.toMatch(/secret|hash/i);

  const agent = buildAuthHeader(key!.token);
  const using = {
    actor_type: 'agent_key',
    actor_account_id: f.owner.account.id,
    actor_key_id: key!.id,
  };
  // Using a key is not a change.
  expect(
    await recordedBy(() => request(agent, 'GET', '/agent/v1/workspaces'))
  ).toEqual([]);
  const spaceMade = await recordedBy(() =>
    request(agent, 'POST', `/agent/v1/workspaces/${f.workspaceId}/spaces`, {
      name: 'Made by an Agent',
    })
  );
  expect(spaceMade).toHaveLength(2);
  expect(spaceMade).toEqual(
    expect.arrayContaining([
      entry({ ...using, kind: 'space_access', after: { role: 'admin' } }),
      entry({ ...using, kind: 'agent_key', action: 'changed' }),
    ])
  );
  let created = '';
  const workspaceMade = await recordedBy(async () => {
    const response = await request(agent, 'POST', '/agent/v1/workspaces', {
      name: 'Made by an Agent',
    });
    created = response.json().id;
  });
  expect(workspaceMade).toEqual(
    expect.arrayContaining([
      entry({ ...using, kind: 'workspace_role', after: { role: 'owner' } }),
      entry({
        ...using,
        kind: 'agent_key',
        action: 'added',
        workspace_id: created,
      }),
    ])
  );
  expect(workspaceMade.every((row) => row.actor_type === 'agent_key')).toBe(
    true
  );

  expect(
    await recordedBy(() =>
      request(
        f.owner.headers,
        'DELETE',
        `${keys}/${key!.id}/created-workspaces/${created}`
      )
    )
  ).toEqual([entry({ ...about, workspace_id: created, action: 'removed' })]);
  const second = await request(f.owner.headers, 'POST', keys, {
    workspaceId: f.workspaceId,
    name: 'Second',
    expiresAt: expiresAt(),
    scopes: { [f.space]: 'write' },
  });
  expect(
    await recordedBy(async () =>
      request(
        await signIn(operator.id),
        'DELETE',
        `/client/v1/accounts/server-administration/agent-keys/${second.json().id}`
      )
    )
  ).toEqual([
    entry({ ...by(operator.id), kind: 'agent_key', action: 'removed' }),
  ]);
  const revoked = await recordedBy(() =>
    request(f.owner.headers, 'DELETE', `${keys}/${key!.id}`)
  );
  expect(revoked).toHaveLength(2);
  expect(revoked.every((row) => row.action === 'removed')).toBe(true);
});

it('records management keys, their delegation, and what is done with them', async () => {
  const f = await setup();
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const operatorHeaders = await signIn(operator.id);
  await database
    .updateTable('users')
    .set({ role: 'admin' })
    .where('id', '=', f.member.userId)
    .execute();
  const delegated = await recordedBy(() =>
    request(
      operatorHeaders,
      'PUT',
      '/client/v1/accounts/server-administration/agent-membership-delegations',
      {
        accountId: f.owner.account.id,
        workspaceId: f.workspaceId,
        enabled: true,
        managedSpaceIds: [f.space],
      }
    )
  );
  expect(delegated).toEqual([
    entry({
      ...by(operator.id),
      kind: 'membership_delegation',
      action: 'added',
      subject_id: f.owner.account.id,
      after: { spaceIds: [f.space] },
    }),
  ]);
  const issue = async (purpose: 'access' | 'membership') => {
    let key = { id: '', token: '' };
    const entries = await recordedBy(async () => {
      const response = await request(
        f.owner.headers,
        'POST',
        '/client/v1/accounts/agent-management-keys',
        {
          name: 'Manager',
          workspaceId: f.workspaceId,
          purpose,
          expiresAt: expiresAt(),
        }
      );
      key = response.json();
    });
    expect(entries).toEqual([
      entry({
        ...by(f.owner.account.id),
        kind: 'management_key',
        action: 'added',
        after: expect.objectContaining({ purpose }),
      }),
    ]);
    return key;
  };
  const membership = await issue('membership');
  const access = await issue('access');
  const base = `/agent/v1/administration/workspaces/${f.workspaceId}`;
  const using = (id: string) => ({
    actor_type: 'management_key',
    actor_account_id: f.owner.account.id,
    actor_key_id: id,
    workspace_id: f.workspaceId,
  });

  const manage = buildAuthHeader(membership.token);
  let invitedId = '';
  const invited = await recordedBy(async () => {
    const response = await request(manage, 'POST', `${base}/invitations`, {
      email: newEmail(),
      role: 'guest',
    });
    invitedId = response.json().id;
  });
  expect(invited).toEqual([
    entry({ actor_type: 'management_key', kind: 'account_status' }),
    entry({ ...using(membership.id), kind: 'workspace_role', action: 'added' }),
  ]);
  expect(
    await recordedBy(() =>
      request(manage, 'DELETE', `${base}/invitations/${invitedId}`)
    )
  ).toEqual([
    entry({
      ...using(membership.id),
      kind: 'workspace_role',
      action: 'removed',
    }),
  ]);
  expect(
    await recordedBy(() =>
      request(
        manage,
        'PATCH',
        `${base}/spaces/${f.space}/members/${f.guest.userId}`,
        { role: 'viewer' }
      )
    )
  ).toEqual([
    entry({
      ...using(membership.id),
      kind: 'space_access',
      subject_id: f.guest.userId,
      after: { role: 'viewer' },
    }),
  ]);

  const administer = buildAuthHeader(access.token);
  expect(
    await recordedBy(() =>
      request(administer, 'PATCH', `${base}/users/${f.member.userId}/role`, {
        role: 'collaborator',
      })
    )
  ).toEqual([
    entry({
      ...using(access.id),
      kind: 'workspace_role',
      before: { role: 'admin' },
      after: { role: 'collaborator' },
    }),
  ]);
  let agentKey = '';
  const agent = { ...using(access.id), kind: 'agent_key' };
  expect(
    await recordedBy(async () => {
      const response = await request(administer, 'POST', `${base}/keys`, {
        accountId: f.owner.account.id,
        name: 'Delegated',
        scopes: { [f.space]: 'read' },
        expiresAt: expiresAt(),
      });
      agentKey = response.json().id;
    })
  ).toEqual([entry({ ...agent, action: 'added' })]);
  expect(
    await recordedBy(() =>
      request(
        f.owner.headers,
        'POST',
        `/client/v1/accounts/agent-keys/${agentKey}/claim`
      )
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      kind: 'agent_key',
      before: expect.objectContaining({ claimed: false }),
      after: expect.objectContaining({ claimed: true }),
    }),
  ]);
  expect(
    await recordedBy(() =>
      request(administer, 'DELETE', `${base}/keys/${agentKey}`)
    )
  ).toEqual([entry({ ...agent, action: 'removed' })]);
  expect(
    await recordedBy(() =>
      request(
        f.owner.headers,
        'DELETE',
        `/client/v1/accounts/agent-management-keys/${access.id}`
      )
    )
  ).toEqual([
    entry({
      ...by(f.owner.account.id),
      kind: 'management_key',
      action: 'removed',
    }),
  ]);
});

it('records what a workspace and the server allow', async () => {
  const f = await setup();
  const operator = await createAccount();
  config.administration.operatorAccountIds = [operator.id];
  const headers = await signIn(operator.id);
  const policy = { ...by(f.owner.account.id), kind: 'workspace_policy' };
  expect(
    await recordedBy(() =>
      request(f.owner.headers, 'PATCH', `${f.base}/agent-keys/policy`, {
        enabled: false,
      })
    )
  ).toEqual([
    entry({
      ...policy,
      before: expect.objectContaining({ agentAccess: true }),
      after: expect.objectContaining({ agentAccess: false }),
    }),
  ]);
  expect(
    await recordedBy(() =>
      request(f.owner.headers, 'PUT', `${f.base}/space-creation-policy`, {
        adminsOnly: true,
      })
    )
  ).toEqual([
    entry({
      ...policy,
      after: expect.objectContaining({ spaceCreationAdminsOnly: true }),
    }),
  ]);

  config.workspace.creation = 'managed';
  const allow = (allowed: boolean) =>
    recordedBy(() =>
      request(
        headers,
        'PUT',
        `/client/v1/accounts/workspace-creation-grants/${f.member.account.id}`,
        { allowed }
      )
    );
  const change = {
    ...by(operator.id),
    workspace_id: null,
    kind: 'workspace_creation',
    subject_id: f.member.account.id,
  };
  expect(await allow(true)).toEqual([entry({ ...change, action: 'added' })]);
  expect(await allow(false)).toEqual([entry({ ...change, action: 'removed' })]);
});

it('records a change of server operators when the server starts', async () => {
  const [first, second] = [
    watch(generateId(IdType.Account)),
    watch(generateId(IdType.Account)),
  ];
  await recordServerOperators([first]);
  expect(await recordedBy(() => recordServerOperators([first]))).toEqual([]);
  expect(await recordedBy(() => recordServerOperators([second]))).toEqual([
    entry({
      actor_type: 'server',
      actor_source: 'configuration',
      kind: 'server_operator',
      action: 'added',
      subject_id: second,
    }),
    entry({ action: 'removed', subject_id: first }),
  ]);
  await database
    .deleteFrom('access_history_state')
    .where('key', '=', 'operators')
    .execute();
});

it('records changes made outside the application as made by someone unknown', async () => {
  const f = await setup();
  expect(
    await recordedBy(() =>
      database
        .updateTable('users')
        .set({ role: 'admin' })
        .where('id', '=', f.guest.userId)
        .execute()
    )
  ).toEqual([
    entry({ actor_type: 'unknown', actor_account_id: null, action: 'changed' }),
  ]);
});

it('names each of many simultaneous actors correctly', async () => {
  const teams = await Promise.all(Array.from({ length: 8 }, setup));
  const entries = await recordedBy(() =>
    Promise.all(
      teams.map((f) =>
        request(
          f.owner.headers,
          'PATCH',
          `${f.base}/users/${f.member.userId}/role`,
          { role: 'admin' }
        )
      )
    )
  );
  expect(entries).toHaveLength(teams.length);
  for (const f of teams)
    expect(
      entries.find((row) => row.workspace_id === f.workspaceId)
    ).toMatchObject(by(f.owner.account.id));
});

it('cannot be rewritten, and only drops entries past their time', async () => {
  const refused = /access_history cannot be changed/;
  await expect(
    sql`update access_history set actor_type = 'server'`.execute(database)
  ).rejects.toThrow(refused);
  await expect(
    sql`delete from access_history where occurred_at > now() - interval '1 day'`.execute(
      database
    )
  ).rejects.toThrow(refused);
  await expect(sql`truncate access_history`.execute(database)).rejects.toThrow(
    refused
  );

  const age = async (days: number) =>
    (
      await sql<{ sequence: string }>`
        insert into access_history
          (occurred_at, actor_type, kind, action, target_type)
        values (now() - ${days} * interval '1 day', 'unknown', 'group',
          'added', 'server')
        returning sequence`.execute(database)
    ).rows[0]!.sequence;
  const [old, kept] = [await age(401), await age(399)];
  await expireAccessHistory();
  const left = await database
    .selectFrom('access_history')
    .select('sequence')
    .where('sequence', 'in', [old, kept])
    .execute();
  expect(left).toEqual([{ sequence: kept }]);
});
