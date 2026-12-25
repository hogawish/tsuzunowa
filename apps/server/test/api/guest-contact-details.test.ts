// Added in the Tsuzunowa fork.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  type NodeAttributes,
  type SyncUserData,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { createNode } from '@colanode/server/lib/nodes';
import { UserSynchronizer } from '@colanode/server/synchronizers/users';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const tag = generateId(IdType.Account).toLowerCase();
const address = (name: string) => `${name}-${tag}@example.com`;
const roles = ['owner', 'admin', 'collaborator', 'guest'] as const;
type Role = (typeof roles)[number];

let workspaceId: string;
let pageId: string;
let databaseId: string;
let publishedId: string;
const people = {} as Record<
  Role | 'target',
  {
    id: string;
    accountId: string;
    deviceId: string;
    email: string;
    headers: { authorization: string };
  }
>;

const addPerson = async (key: Role | 'target', role: Role, name: string) => {
  const account = await createAccount({ email: address(key), name });
  workspaceId ??= (await createWorkspace({ createdBy: account.id })).id;
  const user = await createUser({ account, workspaceId, role });
  const { device, token } = await createDevice({ accountId: account.id });
  people[key] = {
    id: user.id,
    accountId: account.id,
    deviceId: device.id,
    email: account.email,
    headers: buildAuthHeader(token),
  };
};

const add = async (attributes: NodeAttributes, type: IdType, root?: string) => {
  const nodeId = generateId(type);
  await createNode({
    nodeId,
    rootId: root ?? nodeId,
    attributes,
    userId: people.owner.id,
    workspaceId,
  });
  return nodeId;
};

const syncUsers = async (role: Role, cursor = '0') => {
  const { id, accountId, deviceId } = people[role];
  const output = await new UserSynchronizer(
    'users',
    { userId: id, workspaceId, accountId, deviceId },
    { type: 'users' },
    cursor
  ).fetchData();
  return new Map(
    output!.items.map(({ data }) => [data.id, data as SyncUserData])
  );
};

beforeAll(async () => {
  await addPerson('owner', 'owner', 'Olive');
  await addPerson('admin', 'admin', 'Adam');
  await addPerson('collaborator', 'collaborator', 'Mia');
  await addPerson('guest', 'guest', address('guest'));
  // Someone whose name was never set to anything but the address.
  await addPerson('target', 'collaborator', address('target'));

  const space = (name: string) =>
    add(
      {
        type: 'space',
        name,
        description: null,
        avatar: null,
        visibility: 'private',
        collaborators: Object.fromEntries(
          roles.map((role) => [people[role].id, 'admin'])
        ),
      },
      IdType.Space
    );
  const spaceId = await space('Shared');
  publishedId = await space('Published');
  pageId = await createPageNode({
    workspaceId,
    userId: people.owner.id,
    parentId: spaceId,
    rootId: spaceId,
  });
  databaseId = await add(
    { type: 'database', name: 'People', parentId: spaceId, fields: {} },
    IdType.Database,
    spaceId
  );
  await database
    .insertInto('page_shares')
    .values({ page_id: pageId, viewer_id: people.target.id })
    .execute();
  await database
    .insertInto('page_invitations')
    .values(
      (['owner', 'guest'] as const).map((inviter) => ({
        page_id: pageId,
        email: address(`invited-by-${inviter}`),
        token_hash: randomUUID(),
        inviter_id: people[inviter].id,
        role: 'viewer' as const,
        expires_at: new Date(Date.now() + 60_000),
      }))
    )
    .execute();
});
afterAll(() => app.close());

describe('user synchronization', () => {
  it.each(['owner', 'admin', 'collaborator'] as const)(
    'sends every address to the %s',
    async (role) => {
      const users = await syncUsers(role);
      expect(users.size).toBe(5);
      for (const person of Object.values(people))
        expect(users.get(person.id)?.email).toBe(person.email);
      expect(users.get(people.target.id)?.name).toBe(address('target'));
    }
  );

  it('sends a guest names and roles, and no address but their own', async () => {
    const users = await syncUsers('guest');
    expect(users.size).toBe(5);
    expect(users.get(people.guest.id)).toMatchObject({
      email: address('guest'),
      name: address('guest'),
    });
    expect(users.get(people.owner.id)).toMatchObject({
      email: '',
      name: 'Olive',
      role: 'owner',
    });
    expect(users.get(people.target.id)).toMatchObject({
      email: '',
      name: `target-${tag}`,
    });
    users.delete(people.guest.id);
    expect(JSON.stringify([...users.values()])).not.toContain('@');
  });

  it('follows the role the person has now', async () => {
    const setRole = (role: Role) =>
      database
        .updateTable('users')
        .set({ role })
        .where('id', '=', people.guest.id)
        .execute();
    await setRole('collaborator');
    expect((await syncUsers('guest')).get(people.owner.id)?.email).toBe(
      address('owner')
    );
    await setRole('guest');
    expect((await syncUsers('guest')).get(people.owner.id)?.email).toBe('');
  });
});

describe('page sharing', () => {
  const list = async (role: Role) => {
    const response = await app.inject({
      url: `/client/v1/workspaces/${workspaceId}/page-shares/${pageId}/viewers`,
      headers: people[role].headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  it.each(['owner', 'admin', 'collaborator'] as const)(
    'lists people and invitations by address for the %s',
    async (role) => {
      const { viewers, invitations } = await list(role);
      expect(viewers).toMatchObject([
        { id: people.target.id, email: address('target') },
      ]);
      expect(invitations).toHaveLength(2);
    }
  );

  it('lists people by name for a guest, and only their own invitations', async () => {
    const { viewers, invitations } = await list('guest');
    expect(viewers).toMatchObject([
      { id: people.target.id, email: '', name: `target-${tag}` },
    ]);
    expect(invitations).toEqual([
      { email: address('invited-by-guest'), role: 'viewer' },
    ]);
  });
});

describe('matching people by address', () => {
  const match = async (role: Role) => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspaceId}/notion-enrichment/${databaseId}/members`,
      headers: people[role].headers,
      payload: { emails: [people.target.email, people[role].email] },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().ids;
  };

  it.each(['owner', 'admin', 'collaborator'] as const)(
    'finds members for the %s',
    async (role) => {
      expect(await match(role)).toEqual([people.target.id, people[role].id]);
    }
  );

  it('does not tell a guest whose address it is', async () => {
    expect(await match('guest')).toEqual([null, people.guest.id]);
  });
});

describe('content reviews', () => {
  it('names the author to a guest without the address', async () => {
    await database
      .insertInto('content_reviews')
      .values({
        id: randomUUID(),
        workspace_id: workspaceId,
        node_id: pageId,
        target_space_id: publishedId,
        version: 1,
        status: 'in_review',
        snapshot: JSON.stringify({
          attributes: { type: 'page', name: 'Draft', parentId: publishedId },
          content: { type: 'rich_text', blocks: {} },
        }),
        submitted_by: people.target.id,
        submitted_at: new Date(),
        comment: '',
      })
      .execute();
    const author = async (role: Role) => {
      const response = await app.inject({
        url: `/client/v1/workspaces/${workspaceId}/content-reviews/${pageId}`,
        headers: people[role].headers,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().reviews[0].submittedBy;
    };
    expect(await author('guest')).toBe(`target-${tag}`);
    for (const role of ['owner', 'admin', 'collaborator'] as const)
      expect(await author(role)).toBe(address('target'));
  });
});

describe('a key for managing invitations', () => {
  const listWithKey = async (role: Role) => {
    const { accountId, headers } = people[role];
    const granted = await app.inject({
      method: 'PUT',
      url: '/client/v1/accounts/server-administration/agent-membership-delegations',
      headers: people.owner.headers,
      payload: { accountId, workspaceId, enabled: true },
    });
    expect(granted.statusCode, granted.body).toBe(200);
    const issued = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/agent-management-keys',
      headers,
      payload: {
        name: 'invitations',
        workspaceId,
        purpose: 'membership',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const response = await app.inject({
      url: `/agent/v1/administration/workspaces/${workspaceId}/invitations`,
      headers: buildAuthHeader(issued.json().token),
    });
    expect(response.statusCode, response.body).toBe(200);
    return new Map<string, { email: string; name: string }>(
      response.json().map((user: { id: string }) => [user.id, user])
    );
  };

  it('lists addresses unless it belongs to a guest', async () => {
    const operators = config.administration.operatorAccountIds;
    config.administration.operatorAccountIds = [people.owner.accountId];
    try {
      const forMember = await listWithKey('collaborator');
      expect(forMember.get(people.target.id)).toMatchObject({
        email: address('target'),
        name: address('target'),
      });
      const forGuest = await listWithKey('guest');
      expect(forGuest.get(people.target.id)).toMatchObject({
        email: '',
        name: `target-${tag}`,
      });
      expect(forGuest.get(people.guest.id)?.email).toBe(address('guest'));
    } finally {
      config.administration.operatorAccountIds = operators;
    }
  });
});
