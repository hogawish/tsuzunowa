import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import ky from 'ky';
import {
  accountUpdateInputSchema,
  emailRegisterInputSchema,
  MutationStatus,
  syncMutationsInputSchema,
  usersCreateInputSchema,
  WorkspaceStatus,
  workspaceCreateInputSchema,
} from '@colanode/core';

import { seedAccounts, sendMutations } from './api';
import { NodeGenerator } from './node-generator';

test('seed uses current API contracts and the newly created team membership for every user', async () => {
  const accounts = [
    {
      name: 'Owner',
      email: 'owner@example.test',
      password: 'dummy-secret',
      avatar: 'daniel_sykes.webp',
    },
    {
      name: 'Member',
      email: 'member@example.test',
      password: 'dummy-secret',
      avatar: 'mark_lynch.webp',
    },
  ];
  const team = (id: string, role: 'owner' | 'admin') => ({
    id: 'team',
    kind: 'team',
    name: 'Tsuzunowa',
    status: WorkspaceStatus.Active,
    user: { id: `team-user-${id}`, accountId: id, role },
  });
  const calls: string[] = [];
  let failMutations = false;
  const api = ky.create({
    prefixUrl: 'http://seed.invalid/client/v1',
    retry: 0,
    fetch: async (request) => {
      assert.ok(request instanceof Request);
      const route = new URL(request.url).pathname.replace('/client/v1/', '');
      const method = request.method;
      calls.push(`${method} ${route}`);
      const token = request.headers.get('Authorization');

      if (method === 'POST' && route === 'auth/email/register') {
        const input = emailRegisterInputSchema.parse(await request.json());
        const id = input.email === accounts[0]!.email ? 'owner' : 'member';
        return Response.json({
          type: 'success',
          token: id,
          deviceId: id,
          account: { id, email: input.email, name: input.name },
          workspaces: [
            {
              id: `personal-${id}`,
              kind: 'personal',
              name: 'Personal',
              status: WorkspaceStatus.Active,
              user: { id: `personal-user-${id}`, accountId: id, role: 'owner' },
            },
            ...(id === 'member' ? [team(id, 'admin')] : []),
          ],
        });
      }
      if (method === 'POST' && route === 'avatars') {
        assert.ok(token === 'Bearer owner' || token === 'Bearer member');
        const type = request.headers.get('Content-Type');
        assert.ok(type === 'image/png' || type === 'image/webp');
        const bytes = new Uint8Array(await request.arrayBuffer());
        assert.ok(bytes.length > 0);
        if (type === 'image/png')
          assert.deepEqual(
            [...bytes.slice(0, 8)],
            [137, 80, 78, 71, 13, 10, 26, 10]
          );
        else assert.equal(Buffer.from(bytes.slice(8, 12)).toString(), 'WEBP');
        return Response.json({ success: true, id: 'avatar' });
      }
      if (method === 'PATCH' && route === 'accounts/me') {
        const input = accountUpdateInputSchema.parse(await request.json());
        assert.equal(input.avatar, 'avatar');
        return Response.json({ id: token?.slice(7), ...input });
      }
      assert.ok(token === 'Bearer owner' || token === 'Bearer member');
      if (method === 'POST' && route === 'workspaces') {
        assert.equal(token, 'Bearer owner');
        const input = workspaceCreateInputSchema.parse(await request.json());
        assert.equal(input.kind, 'team');
        return Response.json(team('owner', 'owner'));
      }
      if (method === 'POST' && route === 'workspaces/team/users') {
        assert.equal(token, 'Bearer owner');
        assert.deepEqual(usersCreateInputSchema.parse(await request.json()), {
          users: [{ email: accounts[1]!.email, role: 'admin' }],
        });
        return Response.json({
          errors: [],
          users: [
            {
              id: 'team-user-member',
              email: accounts[1]!.email,
              name: 'Member',
              role: 'admin',
              status: 1,
              createdAt: '2026-01-01',
              revision: '1',
            },
          ],
        });
      }
      if (method === 'POST' && route === 'workspaces/team/mutations') {
        const input = syncMutationsInputSchema.parse(await request.json());
        assert.ok(input.mutations.length <= 100);
        return Response.json({
          results: input.mutations.map(({ id }) => ({
            id,
            status: failMutations
              ? MutationStatus.FORBIDDEN
              : MutationStatus.CREATED,
          })),
        });
      }
      throw new Error(`Unexpected route ${method} ${route}`);
    },
  });
  const directory = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'avatars'
  );
  const { users, workspaceId } = await seedAccounts(api, accounts, directory);
  assert.equal(workspaceId, 'team');
  assert.deepEqual(
    users.map(({ userId }) => userId),
    ['team-user-owner', 'team-user-member']
  );
  assert.deepEqual(calls, [
    'POST auth/email/register',
    'POST avatars',
    'PATCH accounts/me',
    'POST avatars',
    'POST workspaces',
    'POST workspaces/team/users',
    'POST auth/email/register',
    'POST avatars',
    'PATCH accounts/me',
  ]);

  new NodeGenerator(workspaceId, users).generate();
  // Validate generated mutations through the current schema, including the first
  // batch from each user, without writing thousands of rows to a real server.
  for (const user of users) {
    syncMutationsInputSchema.parse({ mutations: user.mutations });
    user.mutations = user.mutations.slice(0, 101);
    await sendMutations(api, user, workspaceId);
  }
  assert.equal(
    calls.filter((call) => call === 'POST workspaces/team/mutations').length,
    4
  );
  failMutations = true;
  await assert.rejects(
    sendMutations(api, users[0]!, workspaceId),
    /Seed mutations failed/
  );
});
