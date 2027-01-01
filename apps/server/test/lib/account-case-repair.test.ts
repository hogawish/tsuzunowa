import { sql } from 'kysely';
import { expect, it } from 'vitest';

import { AccountStatus, generateId, IdType, UserStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { repairCaseVariantAccount } from '@colanode/server/lib/account-case-repair';
import { config } from '@colanode/server/lib/config';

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

const pairFixture = async () => {
  const label = generateId(IdType.Account);
  const sourceEmail = `Invite-${label}@example.test`;
  const source = await createAccount({
    email: sourceEmail,
    status: AccountStatus.Pending,
  });
  await database
    .updateTable('accounts')
    .set({ password: null })
    .where('id', '=', source.id)
    .execute();
  const target = await createAccount({ email: sourceEmail.toLowerCase() });
  await createDevice({ accountId: target.id });
  const pair = { sourceId: source.id, targetId: target.id };
  const workspace = () => createWorkspace({ createdBy: target.id });
  const member = (id: string) =>
    createUser({ workspaceId: id, account: source, role: 'guest' });
  return { source, target, pair, workspace, member };
};

const user = (id: string) =>
  database
    .selectFrom('users')
    .select(['account_id', 'role', 'status', 'revision', 'email'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
const account = (id: string) =>
  database
    .selectFrom('accounts')
    .select(['email', 'status'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

it('previews a single pair, preserves overlapping roles, and never rejoins a removed member', async () => {
  const f = await pairFixture();
  const move = await f.member((await f.workspace()).id);
  const overlap = await f.workspace();
  const oldOverlap = await f.member(overlap.id);
  const active = await createUser({
    workspaceId: overlap.id,
    account: f.target,
    role: 'admin',
  });
  const left = await f.workspace();
  const oldLeft = await f.member(left.id);
  const removed = await createUser({
    workspaceId: left.id,
    account: f.target,
    role: 'none',
    status: UserStatus.Removed,
  });
  const before = await Promise.all([user(active.id), user(removed.id)]);
  expect(await repairCaseVariantAccount('preview', f.pair)).toMatchObject({
    status: 'ready',
    memberships: expect.arrayContaining([
      expect.objectContaining({ userId: move.id, action: 'move' }),
      expect.objectContaining({ userId: oldOverlap.id, action: 'retire' }),
      expect.objectContaining({ userId: oldLeft.id, action: 'retire' }),
    ]),
  });
  expect(await user(move.id)).toMatchObject({
    account_id: f.source.id,
    role: 'guest',
  });
  expect(await account(f.source.id)).toMatchObject({
    status: AccountStatus.Pending,
    email: f.source.email,
  });
  expect(await repairCaseVariantAccount('apply', f.pair)).toMatchObject({
    status: 'applied',
  });
  expect(await user(move.id)).toMatchObject({
    account_id: f.target.id,
    role: 'guest',
    email: f.target.email,
  });
  expect(await user(oldOverlap.id)).toMatchObject({
    account_id: f.source.id,
    role: 'none',
    status: UserStatus.Removed,
  });
  expect(await user(oldLeft.id)).toMatchObject({
    account_id: f.source.id,
    role: 'none',
    status: UserStatus.Removed,
  });
  expect(await Promise.all([user(active.id), user(removed.id)])).toEqual(
    before
  );
  expect(await account(f.source.id)).toMatchObject({
    status: AccountStatus.Suspended,
    email: `${f.source.id}@case-recovery.invalid`,
  });
  const applied = await user(move.id);
  expect(await repairCaseVariantAccount('apply', f.pair)).toEqual({
    status: 'already-applied',
  });
  expect(await user(move.id)).toEqual(applied);
  expect(await repairCaseVariantAccount('undo', f.pair)).toEqual({
    status: 'undone',
  });
  expect(await repairCaseVariantAccount('undo', f.pair)).toEqual({
    status: 'already-undone',
  });
  expect(await account(f.source.id)).toEqual({
    status: AccountStatus.Pending,
    email: f.source.email,
  });
  expect(await user(move.id)).toMatchObject({
    account_id: f.source.id,
    role: 'guest',
    email: f.source.email,
  });
  expect(await user(oldOverlap.id)).toMatchObject({
    account_id: f.source.id,
    role: 'guest',
    status: UserStatus.Active,
  });
});

it('stops for ambiguous, active-active, or suspended pairs', async () => {
  const f = await pairFixture();
  await createAccount({ email: f.source.email.toUpperCase() });
  expect(await repairCaseVariantAccount('preview', f.pair)).toMatchObject({
    status: 'blocked',
    reason: 'case-variant-group-is-not-this-pair',
  });
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Active })
    .where('id', '=', f.source.id)
    .execute();
  expect(await repairCaseVariantAccount('apply', f.pair)).toMatchObject({
    status: 'blocked',
    reason: 'pair-is-not-unused-invitation-and-active-account',
  });
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Pending })
    .where('id', '=', f.source.id)
    .execute();
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Suspended })
    .where('id', '=', f.target.id)
    .execute();
  expect(await repairCaseVariantAccount('apply', f.pair)).toMatchObject({
    status: 'blocked',
    reason: 'pair-is-not-unused-invitation-and-active-account',
  });
});

it('reports direct share and embedded references without moving the membership', async () => {
  const f = await pairFixture();
  const w = await f.workspace();
  const source = await f.member(w.id);
  const owner = await createUser({
    workspaceId: w.id,
    account: f.target,
    role: 'owner',
  });
  const space = await createSpaceNode({ workspaceId: w.id, userId: owner.id });
  const page = await createPageNode({
    workspaceId: w.id,
    userId: owner.id,
    rootId: space,
    parentId: space,
  });
  await database
    .insertInto('page_shares')
    .values({ page_id: page, viewer_id: source.id })
    .execute();
  await sql`update nodes set attributes = jsonb_set(attributes, '{metadata}', jsonb_build_object('reference', ${source.id}::text)) where id = ${page}`.execute(
    database
  );
  expect(await repairCaseVariantAccount('apply', f.pair)).toMatchObject({
    status: 'blocked',
    reason: 'explicit-reference-requires-review',
    references: expect.arrayContaining([
      'page_shares.viewer_id',
      'nodes.attributes',
    ]),
  });
  expect(await user(source.id)).toMatchObject({
    account_id: f.source.id,
    role: 'guest',
  });
});

it('rolls back the membership and retirement when recording the repair fails', async () => {
  const f = await pairFixture();
  const pending = await f.member((await f.workspace()).id);
  await sql`create function reject_case_repair_for_test() returns trigger language plpgsql as $$
    begin raise exception 'Synthetic late failure'; end; $$`.execute(database);
  try {
    await sql`create trigger reject_case_repair_for_test before insert on account_case_repairs
      for each row execute function reject_case_repair_for_test()`.execute(
      database
    );
    await expect(repairCaseVariantAccount('apply', f.pair)).rejects.toThrow(
      'Synthetic late failure'
    );
    expect(await user(pending.id)).toMatchObject({
      account_id: f.source.id,
      role: 'guest',
    });
    expect(await account(f.source.id)).toEqual({
      status: AccountStatus.Pending,
      email: f.source.email,
    });
  } finally {
    await sql`drop function reject_case_repair_for_test() cascade`.execute(
      database
    );
  }
});

it.each(['account_identities', 'operator_sign_in_links'] as const)(
  'does not take an account with a row in %s for an unused invitation',
  async (table) => {
    const f = await pairFixture();
    await f.member((await f.workspace()).id);
    const now = new Date();
    if (table === 'account_identities')
      await database
        .insertInto(table)
        .values({
          account_id: f.source.id,
          issuer: 'https://provider.example.test',
          subject: f.source.id.toUpperCase(),
          stable_id: 'person',
          linked_at: now,
          last_sign_in_at: now,
          last_connection_id: 'connection',
        })
        .execute();
    else
      await database
        .insertInto(table)
        .values({
          account_id: f.source.id,
          token_hash: 'hash',
          created_at: now,
          expires_at: now,
        })
        .execute();
    for (const mode of ['preview', 'apply'] as const)
      expect(await repairCaseVariantAccount(mode, f.pair)).toEqual({
        status: 'blocked',
        reason: 'explicit-reference-requires-review',
        references: [`${table}.account_id`],
      });
    expect(await account(f.source.id)).toEqual({
      status: AccountStatus.Pending,
      email: f.source.email,
    });
  }
);

it('looks for the account in the changes to the sign-in provider', async () => {
  const f = await pairFixture();
  await database
    .insertInto('sign_in_provider_audit')
    .values([
      {
        action: 'linked',
        actor_account_id: f.target.id,
        subject_account_id: f.source.id,
        fields: '[]',
      },
      {
        action: 'changed',
        actor_account_id: f.source.id,
        subject_account_id: null,
        fields: '[]',
      },
    ])
    .execute();
  expect(await repairCaseVariantAccount('apply', f.pair)).toMatchObject({
    status: 'blocked',
    references: [
      'sign_in_provider_audit.actor_account_id',
      'sign_in_provider_audit.subject_account_id',
    ],
  });
});

it('leaves no column that names an account out of the search', async () => {
  const { rows } = await sql<{ name: string }>`
    select table_name || '.' || column_name as name
    from information_schema.columns
    where table_schema = current_schema()
      and column_name ~* 'password|secret|token|cipher|credential|salt|nonce|verification_code'
      and column_name ~* '(account|user|actor|owner|member|person|viewer|_by$)'
  `.execute(database);
  expect(rows).toEqual([]);
});

it('works for somebody who signs in with the provider', async () => {
  const f = await pairFixture();
  const now = new Date();
  await database
    .insertInto('account_identities')
    .values({
      account_id: f.target.id,
      issuer: 'https://provider.example.test',
      subject: f.target.id,
      stable_id: 'person',
      linked_at: now,
      last_sign_in_at: now,
      last_connection_id: 'connection',
    })
    .execute();
  expect(await repairCaseVariantAccount('apply', f.pair)).toMatchObject({
    status: 'applied',
  });
});

it('keeps a repaired account out of the suspended people until it is undone', async () => {
  const f = await pairFixture();
  const operator = await createAccount();
  const headers = buildAuthHeader(
    (await createDevice({ accountId: operator.id })).token
  );
  const before = config.administration.operatorAccountIds;
  config.administration.operatorAccountIds = [operator.id];
  const app = buildTestApp();
  const url = '/client/v1/accounts/server-administration/accounts';
  const post = (path: string, payload: object) =>
    app.inject({ method: 'POST', url: `${url}${path}`, headers, payload });
  const suspended = async () =>
    (await post('/search', { suspended: true })).json().suspendedCount;
  try {
    const count = await suspended();
    await repairCaseVariantAccount('apply', f.pair);
    const found = await post('/search', { search: f.source.id });
    expect(found.statusCode).toBe(200);
    expect(found.json().items).toEqual([]);
    expect(await suspended()).toBe(count);

    const resumed = await post(`/${f.source.id}/resume`, {});
    expect(resumed.statusCode).toBe(409);
    expect(resumed.json().message).toContain('Undo the repair');
    expect(await repairCaseVariantAccount('undo', f.pair)).toEqual({
      status: 'undone',
    });
    const back = await post('/search', { search: f.source.email });
    expect(back.json().items.map(({ id }: { id: string }) => id)).toContain(
      f.source.id
    );
  } finally {
    config.administration.operatorAccountIds = before;
    await app.close();
  }
});
