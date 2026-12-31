import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';

import {
  type AccountSyncOutput,
  FileStatus,
  generateId,
  IdType,
  MutationStatus,
  type NodeAttributes,
  type WorkspaceOutput,
  type WorkspaceRequest,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { findOnlyOwnedWorkspaces } from '@colanode/server/lib/account-suspension';
import { config } from '@colanode/server/lib/config';
import { workspaceConfigSchema } from '@colanode/server/lib/config/workspace';
import {
  getDocumentSyncAccess,
  getRootSyncAccess,
} from '@colanode/server/lib/groups';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
} from '../helpers/seed';

const app = buildTestApp();
const addJob = vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
const originalWorkspace = config.workspace;
const originalAdministration = config.administration;
const moves = '/client/v1/accounts/workspace-moves';
const requests = '/client/v1/accounts/workspace-requests';
const administered =
  '/client/v1/accounts/server-administration/workspace-requests';

type Person = { id: string; email: string; headers: Record<string, string> };
let operator: Person;
let person: Person;
let other: Person;

const signIn = async (): Promise<Person> => {
  const { id, email } = await createAccount();
  const { token } = await createDevice({ accountId: id });
  return { id, email, headers: buildAuthHeader(token) };
};
const call = (
  { headers }: Person,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  url: string,
  payload?: object
) => app.inject({ method, url, headers, payload });

const move = { moveId: 'move1', sourceId: 'device', name: 'Notes' };
const start = async (who: Person, more: object = {}) => {
  const response = await call(who, 'POST', moves, {
    ...move,
    items: 3,
    bytes: 100,
    ...more,
  });
  return {
    status: response.statusCode,
    workspace: response.json<{ workspace: WorkspaceOutput }>().workspace,
  };
};
const approved = async (who: Person, contents: object = {}) => {
  const asked = await call(who, 'POST', requests, {
    name: 'Shooting',
    purpose: 'Plans of the next shooting',
    contents: {
      sourceId: 'device',
      items: 3,
      files: 1,
      bytes: 100,
      ...contents,
    },
  });
  const { id } = asked.json<WorkspaceRequest>();
  const answer = await call(operator, 'POST', `${administered}/${id}/approve`);
  expect(answer.statusCode).toBe(204);
  return id;
};
const requestOf = async (who: Person) =>
  (await call(who, 'GET', requests)).json<{ requests: WorkspaceRequest[] }>()
    .requests[0]!;
const sync = async (who: Person) =>
  (
    await call(who, 'POST', '/client/v1/accounts/sync')
  ).json<AccountSyncOutput>();
const create = async (
  who: Person,
  workspaceId: string,
  ...nodes: [string, NodeAttributes][]
) => {
  const response = await call(
    who,
    'POST',
    `/client/v1/workspaces/${workspaceId}/mutations`,
    {
      mutations: nodes.map(([nodeId, attributes]) =>
        buildCreateNodeMutation({ nodeId, attributes })
      ),
    }
  );
  return response.statusCode === 200
    ? response
        .json<{ results: { status: MutationStatus }[] }>()
        .results.map(({ status }) => status)
    : response.statusCode;
};
const space = (userId: string): [string, NodeAttributes] => [
  generateId(IdType.Space),
  {
    type: 'space',
    name: 'Home',
    visibility: 'private',
    collaborators: { [userId]: 'admin' },
  },
];
const page = (parentId: string): [string, NodeAttributes] => [
  generateId(IdType.Page),
  { type: 'page', name: 'Plan', parentId },
];
const file = (parentId: string, size: number): [string, NodeAttributes] => [
  generateId(IdType.File),
  {
    type: 'file',
    subtype: 'other',
    parentId,
    name: 'List',
    originalName: 'list.txt',
    mimeType: 'text/plain',
    extension: '.txt',
    size,
    version: '1',
    status: FileStatus.Pending,
  },
];
const { CREATED, FORBIDDEN, OK } = MutationStatus;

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
});
afterEach(() => {
  config.workspace = originalWorkspace;
  config.administration = originalAdministration;
});
afterAll(() => app.close());

it('starts once with an approval, and opens what arrived', async () => {
  expect((await start(person)).status).toBe(409);
  const requestId = await approved(person);
  // The approval is for one person and for one workspace on a device.
  expect((await start(other, { requestId })).status).toBe(409);
  expect((await start(person, { requestId, sourceId: 'else' })).status).toBe(
    409
  );
  const [first, second] = await Promise.all([
    start(person, { requestId }),
    start(person, { requestId }),
  ]);
  expect(first.workspace).toMatchObject({
    name: 'Shooting',
    kind: 'team',
    status: WorkspaceStatus.Moving,
    user: { accountId: person.id, role: 'owner' },
  });
  expect(second.workspace).toEqual(first.workspace);
  const { id, user } = first.workspace;
  expect(await requestOf(person)).toMatchObject({
    state: 'moving',
    workspaceId: id,
  });
  // Nothing is in it that did not come from the device.
  const nodes = () =>
    database
      .selectFrom('nodes')
      .select('id')
      .where('workspace_id', '=', id)
      .execute();
  expect(await nodes()).toEqual([]);

  const [home, plan] = [space(user.id), page('')];
  expect(await create(person, id, home)).toEqual([CREATED]);
  plan[1] = { ...plan[1], parentId: home[0] } as NodeAttributes;
  expect(await create(person, id, plan)).toEqual([CREATED]);
  expect(await getRootSyncAccess(id, user.id, home[0])).toBe(home[0]);
  expect(await getDocumentSyncAccess(id, user.id, home[0], plan[0])).toBe(
    home[0]
  );

  const opened = await call(person, 'POST', `${moves}/move1/open`);
  expect(opened.json().workspace).toMatchObject({
    id,
    status: WorkspaceStatus.Active,
  });
  expect((await call(person, 'POST', `${moves}/move1/open`)).statusCode).toBe(
    200
  );
  expect((await requestOf(person)).state).toBe('done');
  expect((await sync(person)).workspaces.map((item) => item.id)).toEqual([id]);
  expect((await call(person, 'POST', `${moves}/move1/cancel`)).statusCode).toBe(
    409
  );
  expect(await nodes()).toHaveLength(2);
  // Started again by a device that had not heard of it.
  expect((await start(person, { requestId })).workspace.id).toBe(id);
});

it('shows nobody a workspace that is not open yet', async () => {
  const requestId = await approved(person);
  const { workspace } = await start(person, { requestId });
  const at = `/client/v1/workspaces/${workspace.id}`;

  const synced = await sync(person);
  expect(synced.workspaces).toEqual([]);
  expect(synced.moving).toEqual([workspace.user.id]);
  expect((await sync(other)).moving).toBeUndefined();

  expect((await call(other, 'GET', at)).statusCode).toBe(403);
  expect((await call(operator, 'GET', at)).statusCode).toBe(403);
  for (const [method, path, payload] of [
    ['POST', '/users', { users: [{ email: other.email, role: 'admin' }] }],
    ['PATCH', '', { name: 'Else' }],
    ['DELETE', '', undefined],
  ] as const)
    expect((await call(person, method, at + path, payload)).statusCode).toBe(
      409
    );
  expect(
    await create(person, workspace.id, [
      generateId(IdType.Chat),
      {
        type: 'chat',
        collaborators: { [workspace.user.id]: 'admin' },
      },
    ])
  ).toEqual([FORBIDDEN]);
  expect(await create(other, workspace.id, space(workspace.user.id))).toBe(403);
  // It keeps nobody from being suspended.
  expect((await findOnlyOwnedWorkspaces(database, [person.id])).size).toBe(0);
});

it('takes no more than what was approved', async () => {
  const requestId = await approved(person);
  expect((await start(person, { requestId, items: 204 })).status).toBe(409);
  const { workspace } = await start(person, { requestId });
  const { id, user } = workspace;
  await database
    .updateTable('workspace_moves')
    // Smaller than what an approval leaves room for, to get there quickly.
    .set({ allowed_items: '3', allowed_bytes: '100' } as never)
    .where('workspace_id', '=', id)
    .execute();

  const home = space(user.id);
  expect(await create(person, id, home)).toEqual([CREATED]);
  const [plan, list] = [page(home[0]), page(home[0])];
  expect(await create(person, id, plan, list, page(home[0]))).toEqual([
    CREATED,
    CREATED,
    FORBIDDEN,
  ]);
  // One that is there already is not counted twice.
  expect(await create(person, id, plan, page(home[0]))).toEqual([
    OK,
    FORBIDDEN,
  ]);
  expect(await create(person, id, file(plan[0], 60))).toEqual([CREATED]);
  expect(
    await create(person, id, file(plan[0], 60), file(plan[0], 40))
  ).toEqual([FORBIDDEN, CREATED]);

  await database
    .updateTable('workspace_moves')
    .set({ allowed_items: '2' } as never)
    .where('workspace_id', '=', id)
    .execute();
  expect((await call(person, 'POST', `${moves}/move1/open`)).statusCode).toBe(
    409
  );
});

it('leaves nothing of a move that is given up, and keeps the approval', async () => {
  const requestId = await approved(person);
  const { workspace } = await start(person, { requestId });
  // Somebody else has no such move, whatever number they name.
  await call(other, 'POST', `${moves}/move1/cancel`);
  expect((await requestOf(person)).state).toBe('moving');
  const cancel = () => call(person, 'POST', `${moves}/move1/cancel`);
  addJob.mockClear();
  expect((await cancel()).statusCode).toBe(204);
  expect(addJob.mock.calls.map(([job]) => job)).toEqual([
    { type: 'workspace.clean', workspaceId: workspace.id },
  ]);
  expect((await cancel()).statusCode).toBe(204);
  const exists = (id: string) =>
    database
      .selectFrom('workspaces')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
  expect(await exists(workspace.id)).toBeUndefined();
  expect(await requestOf(person)).toMatchObject({
    state: 'approved',
    workspaceId: null,
  });
  // A device that still thinks of it as begun is told so.
  expect((await start(person, { requestId, resume: true })).status).toBe(404);

  const again = await start(person, { requestId, moveId: 'move2' });
  expect(again.workspace.id).not.toBe(workspace.id);
  const stop = await call(
    operator,
    'POST',
    `${administered}/${requestId}/revoke`,
    { reason: 'Not now.' }
  );
  expect(stop.statusCode).toBe(204);
  expect(await exists(again.workspace.id)).toBeUndefined();
  expect(await requestOf(person)).toMatchObject({
    state: 'revoked',
    reason: 'Not now.',
  });
  const late = { requestId, moveId: 'move2', resume: true };
  expect((await start(person, late)).status).toBe(404);
});

it('asks for an approval only where the server wants one', async () => {
  const permission = async (who: Person) =>
    (await call(who, 'GET', '/client/v1/accounts/creation-capabilities')).json<{
      moveWorkspace: string;
    }>().moveWorkspace;
  expect(await permission(person)).toBe('ask');
  expect(await permission(operator)).toBe('free');
  expect((await start(operator)).workspace.name).toBe('Notes');

  config.workspace = workspaceConfigSchema.parse({
    creation: 'allowlist',
    allowedCreatorAccountIds: [person.id],
  });
  expect(await permission(other)).toBe('no');
  expect((await start(other)).status).toBe(403);
  expect(await permission(person)).toBe('free');

  config.workspace = workspaceConfigSchema.parse({});
  expect(await permission(other)).toBe('free');
  const { workspace } = await start(other);
  // Without an approval there is no size to keep to.
  const home = space(workspace.user.id);
  expect(await create(other, workspace.id, home)).toEqual([CREATED]);
  expect(
    await create(other, workspace.id, ...[1, 2, 3, 4].map(() => page(home[0])))
  ).toEqual([CREATED, CREATED, CREATED, CREATED]);
});
