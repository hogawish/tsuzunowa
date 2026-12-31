import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

import {
  AccountStatus,
  type WorkspaceRequest,
  type WorkspaceRequestPage,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import { workspaceConfigSchema } from '@colanode/server/lib/config/workspace';
import { lockUsableApproval } from '@colanode/server/lib/workspace-requests';

import { buildTestApp } from '../helpers/app';
import { buildAuthHeader, createAccount, createDevice } from '../helpers/seed';

const app = buildTestApp();
const originalWorkspace = config.workspace;
const originalAdministration = config.administration;
const own = '/client/v1/accounts/workspace-requests';
const administered =
  '/client/v1/accounts/server-administration/workspace-requests';

type Person = { id: string; headers: Record<string, string> };
let operator: Person;
let person: Person;
let other: Person;

const signIn = async (): Promise<Person> => {
  const { id } = await createAccount();
  const { token } = await createDevice({ accountId: id });
  return { id, headers: buildAuthHeader(token) };
};
const get = async <T>({ headers }: Person, url: string) => {
  const response = await app.inject({ url, headers });
  return { status: response.statusCode, body: response.json<T>() };
};
const post = ({ headers }: Person, url: string, payload?: object) =>
  app.inject({ method: 'POST', url, headers, payload });
const ask = async (who: Person, contents?: object) => {
  const response = await post(who, own, {
    name: 'Shooting',
    purpose: 'Plans of the next shooting',
    contents,
  });
  expect(response.statusCode).toBe(200);
  return response.json<WorkspaceRequest>();
};
const decide = async (
  who: Person,
  id: string,
  action: 'approve' | 'return' | 'revoke'
) =>
  (
    await post(
      who,
      `${administered}/${id}/${action}`,
      action === 'approve' ? undefined : { reason: 'Please say for whom.' }
    )
  ).statusCode;
const mine = async (who: Person) =>
  (await get<{ requests: WorkspaceRequest[] }>(who, own)).body.requests;
const workspacesOf = (who: Person) =>
  database
    .selectFrom('workspaces')
    .innerJoin('users', 'users.workspace_id', 'workspaces.id')
    .select(['workspaces.id', 'workspaces.name', 'users.role', 'account_id'])
    .where('workspaces.created_by', '=', who.id)
    .execute();
const contents = { sourceId: 'device', items: 10, files: 2, bytes: 1000 };
const canUse = (who: Person, id: string) =>
  database
    .transaction()
    .execute(async (tx) => !!(await lockUsableApproval(tx, who.id, id)));

beforeAll(async () => {
  await app.ready();
});
beforeEach(async () => {
  [operator, person, other] = [await signIn(), await signIn(), await signIn()];
  config.workspace = workspaceConfigSchema.parse({ creation: 'managed' });
  config.administration = {
    ...originalAdministration,
    operatorAccountIds: [operator.id],
  };
  await database.deleteFrom('workspace_requests').execute();
});
afterEach(() => {
  config.workspace = originalWorkspace;
  config.administration = originalAdministration;
});
afterAll(() => app.close());

it('makes one workspace, owned by the one who asked, when it is approved', async () => {
  const request = await ask(person);
  expect(request).toMatchObject({ state: 'waiting', contents: null });
  expect(await workspacesOf(person)).toEqual([]);

  // Pressed twice at the same moment, by two administrators.
  const second = await signIn();
  config.administration.operatorAccountIds.push(second.id);
  const answers = await Promise.all([
    decide(operator, request.id, 'approve'),
    decide(second, request.id, 'approve'),
    decide(operator, request.id, 'approve'),
  ]);
  expect(answers.sort()).toEqual([204, 409, 409]);

  const [workspace, ...more] = await workspacesOf(person);
  expect(more).toEqual([]);
  expect(workspace).toMatchObject({
    name: 'Shooting',
    role: 'owner',
    account_id: person.id,
  });
  expect(await mine(person)).toMatchObject([
    { state: 'done', workspaceId: workspace!.id },
  ]);
  // It was for this one. They still may not create workspaces by themselves.
  const created = await post(person, '/client/v1/workspaces', { name: 'More' });
  expect(created.statusCode).toBe(403);
});

it('lets nobody decide who does not administer the server', async () => {
  const request = await ask(person);
  // Being allowed to create workspaces is not enough.
  await database
    .insertInto('workspace_creation_audit')
    .values({
      target_account_id: other.id,
      allowed: true,
      changed_by: operator.id,
    })
    .execute();
  for (const who of [person, other]) {
    for (const action of ['approve', 'return', 'revoke'] as const)
      expect(await decide(who, request.id, action)).toBe(403);
    expect((await get(who, administered)).status).toBe(403);
    expect((await get(who, `${administered}/history`)).status).toBe(403);
  }
  // Nor is a missing one told apart.
  const missing = crypto.randomUUID();
  expect(await decide(other, missing, 'approve')).toBe(403);
  expect(await decide(operator, missing, 'approve')).toBe(404);
  // An administrator who was suspended is none.
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Suspended })
    .where('id', '=', operator.id)
    .execute();
  expect(await decide(operator, request.id, 'approve')).not.toBe(204);
  expect(await mine(person)).toMatchObject([{ state: 'waiting' }]);
  expect(await workspacesOf(person)).toEqual([]);
});

it('shows and changes only the requests of the one who is signed in', async () => {
  const request = await ask(person);
  expect(await mine(other)).toEqual([]);
  const withdrawal = `${own}/${request.id}/withdraw`;
  expect((await post(other, withdrawal)).statusCode).toBe(404);
  expect(await mine(person)).toMatchObject([{ state: 'waiting' }]);

  expect((await post(person, withdrawal)).statusCode).toBe(204);
  expect(await mine(person)).toMatchObject([{ state: 'withdrawn' }]);
  expect(await decide(operator, request.id, 'approve')).toBe(409);
  expect(await workspacesOf(person)).toEqual([]);
});

it('returns a request with a reason, and keeps who decided what', async () => {
  const first = await ask(person);
  const twice = await post(person, own, { name: 'Again', purpose: 'Again' });
  expect(twice.statusCode).toBe(409);

  const noReason = await post(operator, `${administered}/${first.id}/return`, {
    reason: ' ',
  });
  expect(noReason.statusCode).toBe(400);
  expect(await decide(operator, first.id, 'return')).toBe(204);
  expect(await mine(person)).toMatchObject([
    { state: 'returned', reason: 'Please say for whom.' },
  ]);

  const next = await ask(person);
  const waiting = await get<WorkspaceRequestPage>(operator, administered);
  expect(waiting.body).toMatchObject({
    enabled: true,
    waiting: 1,
    items: [{ id: next.id, account: { id: person.id } }],
  });
  expect(await decide(operator, next.id, 'approve')).toBe(204);
  const history = await get<WorkspaceRequestPage>(
    operator,
    `${administered}/history`
  );
  expect(history.body.items).toMatchObject([
    { id: next.id, state: 'done', decidedBy: { id: operator.id } },
    { id: first.id, state: 'returned', decidedBy: { id: operator.id } },
  ]);
  for (const { decidedAt } of history.body.items)
    expect(Date.parse(decidedAt!)).toBeGreaterThan(Date.now() - 60_000);
});

it('asks once when it is pressed twice', async () => {
  const input = { name: 'Shooting', purpose: 'Plans' };
  const answers = await Promise.all(
    [1, 2, 3].map(async () => (await post(person, own, input)).statusCode)
  );
  expect(answers.sort()).toEqual([200, 409, 409]);
  expect(await mine(person)).toHaveLength(1);
});

it('creates nothing yet for a workspace that is on a device', async () => {
  const request = await ask(person, contents);
  expect(await canUse(person, request.id)).toBe(false);
  expect(await decide(operator, request.id, 'approve')).toBe(204);
  const [approved] = await mine(person);
  expect(approved).toMatchObject({
    state: 'approved',
    contents,
    allowed: { items: 210, bytes: 1000 + 100 * 1024 * 1024 },
    workspaceId: null,
  });
  const days = (Date.parse(approved!.expiresAt!) - Date.now()) / 86_400_000;
  expect(Math.round(days)).toBe(30);
  expect(await workspacesOf(person)).toEqual([]);
  expect(await canUse(person, request.id)).toBe(true);
  // Only the one who asked can use it.
  expect(await canUse(other, request.id)).toBe(false);
});

it('does not let an approval be used that was taken back or is too old', async () => {
  const request = await ask(person, contents);
  await decide(operator, request.id, 'approve');
  expect(await decide(other, request.id, 'revoke')).toBe(403);
  expect(await decide(operator, request.id, 'revoke')).toBe(204);
  expect(await canUse(person, request.id)).toBe(false);
  expect(await decide(operator, request.id, 'approve')).toBe(409);
  expect(await mine(person)).toMatchObject([
    { state: 'revoked', reason: 'Please say for whom.' },
  ]);

  const late = await ask(person, contents);
  await decide(operator, late.id, 'approve');
  await database
    .updateTable('workspace_requests')
    .set({ expires_at: new Date(Date.now() - 1000) })
    .where('id', '=', late.id)
    .execute();
  expect(await canUse(person, late.id)).toBe(false);
  expect((await mine(person))[0]).toMatchObject({ state: 'expired' });
  // It can be asked for again, which leaves nothing of the old approval.
  const again = await ask(person, contents);
  expect((await mine(person)).map(({ id, state }) => [id, state])).toEqual([
    [again.id, 'waiting'],
    [late.id, 'withdrawn'],
    [request.id, 'revoked'],
  ]);
});

it('waits with the approval of someone who cannot sign in', async () => {
  const request = await ask(person);
  await database
    .updateTable('accounts')
    .set({ status: AccountStatus.Suspended })
    .where('id', '=', person.id)
    .execute();
  expect(await decide(operator, request.id, 'approve')).toBe(409);
  expect(await workspacesOf(person)).toEqual([]);
});

it('offers it only where administrators decide, to those who need it', async () => {
  const capability = async (who: Person) =>
    (
      await get<{ requestWorkspace?: boolean }>(
        who,
        '/client/v1/accounts/creation-capabilities'
      )
    ).body.requestWorkspace;
  expect(await capability(person)).toBe(true);
  expect(await capability(operator)).toBeUndefined();
  const input = { name: 'Shooting', purpose: 'Plans' };
  expect((await post(operator, own, input)).statusCode).toBe(409);

  for (const creation of ['all', 'allowlist']) {
    config.workspace = workspaceConfigSchema.parse({ creation });
    expect(await capability(person)).toBeUndefined();
    expect((await post(person, own, input)).statusCode).toBe(409);
    expect(
      (await get<WorkspaceRequestPage>(operator, administered)).body
    ).toEqual({ enabled: false, waiting: 0, items: [], nextCursor: null });
  }
});
