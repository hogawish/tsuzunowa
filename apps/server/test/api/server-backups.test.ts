import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import { type BackupStatus, backupStatusSchema } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { addBackupStatusKeys } from '@colanode/server/data/migrations/00109-backup-status-keys';
import { config } from '@colanode/server/lib/config';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

type Headers = Record<string, string>;
type Purpose = 'access' | 'membership' | 'backup-status';

const app = buildTestApp();
const screen = '/client/v1/accounts/server-administration/backups';
const keys = '/client/v1/accounts/agent-management-keys';
const administration = '/agent/v1/administration';
const api = `${administration}/backup-status`;
const operatorsBefore = config.administration.operatorAccountIds;

let folder: string;
let file: string;
let workspaceId: string;
let userId: string;
let spaceId: string;
let asOperator: Headers;
let asOwner: Headers;

const now = () => Math.floor(Date.now() / 1000);
const success = (finished: number) => ({
  result: 'success',
  finished,
  generation: '2027-01-05_043000',
  attachments: 1200,
  sent_files: 3,
  sent_bytes: 4096,
  paused_seconds: 0.6,
  seconds: 42,
  warnings: ['2 attachments are in external storages'],
});
const failure = (finished: number) => ({
  result: 'failure',
  finished,
  error: 'rclone copyto failed (1)',
  warnings: [],
});
const record = (changes: object = {}) => ({
  version: 1,
  max_age_seconds: 36 * 3600,
  last_success: now() - 60,
  days: ['2027-01-04_043000', '2027-01-05_043000'],
  runs: [success(now() - 60)],
  ...changes,
});
const write = (content: unknown) =>
  writeFile(
    file,
    typeof content === 'string' ? content : JSON.stringify(content)
  );
const ask = (headers: Headers, url = screen) => app.inject({ url, headers });
const read = async (): Promise<BackupStatus> => {
  const response = await ask(asOperator);
  expect(response.statusCode).toBe(200);
  return backupStatusSchema.parse(response.json());
};
const capability = async (headers: Headers) =>
  (await ask(headers, `${keys}/capabilities/${workspaceId}`)).json();
const issue = (
  headers: Headers,
  purpose: Purpose,
  workspace: string | null = null
) =>
  app.inject({
    method: 'POST',
    url: keys,
    headers,
    payload: {
      name: 'watcher',
      purpose,
      workspaceId: workspace,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    },
  });
const issued = async (headers: Headers, purpose: Purpose, workspace?: string) =>
  buildAuthHeader((await issue(headers, purpose, workspace)).json().token);

beforeAll(async () => {
  await app.ready();
  folder = await mkdtemp(path.join(os.tmpdir(), 'backup-status-'));
  file = path.join(folder, 'status.json');
  const operator = await createAccount();
  const owner = await createAccount();
  const workspace = await createWorkspace({ createdBy: owner.id });
  workspaceId = workspace.id;
  const ownUser = await createUser({
    workspaceId,
    account: owner,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId,
    account: await createAccount(),
    role: 'collaborator',
  });
  userId = member.id;
  spaceId = await createSpaceNode({ workspaceId, userId: ownUser.id });
  config.administration.operatorAccountIds = [operator.id];
  const auth = async (accountId: string) =>
    buildAuthHeader((await createDevice({ accountId })).token);
  asOperator = await auth(operator.id);
  asOwner = await auth(owner.id);
});
beforeEach(() => {
  process.env.TSUZUNOWA_BACKUP_STATUS_FILE = file;
});
afterEach(async () => {
  await rm(file, { recursive: true, force: true });
});
afterAll(async () => {
  delete process.env.TSUZUNOWA_BACKUP_STATUS_FILE;
  config.administration.operatorAccountIds = operatorsBefore;
  await rm(folder, { recursive: true });
  await app.close();
});

it('offers nothing on a server that was not told about a backup', async () => {
  delete process.env.TSUZUNOWA_BACKUP_STATUS_FILE;
  expect((await capability(asOperator)).backups).toBe(false);
  expect((await ask(asOperator)).statusCode).toBe(404);
  const watcher = await issued(asOperator, 'backup-status');
  expect((await ask(watcher, api)).statusCode).toBe(404);
});

it('tells only operators', async () => {
  await write(record());
  expect((await capability(asOperator)).backups).toBe(true);
  expect((await capability(asOwner)).backups).toBe(false);
  expect((await ask(asOwner)).statusCode).toBe(403);
  expect((await ask({})).statusCode).toBe(401);
});

describe('the record', () => {
  it('is not there before the first backup', async () => {
    expect(await read()).toMatchObject({
      state: 'none',
      overdue: true,
      lastSuccessAt: null,
      runs: [],
    });
  });

  it('shows the last success, the runs and the days, the newest first', async () => {
    const [earlier, later] = [now() - 7200, now() - 60];
    await write(
      record({
        last_success: earlier,
        runs: [success(earlier), failure(later)],
      })
    );
    const status = await read();
    expect(status).toMatchObject({
      state: 'recorded',
      overdue: false,
      lastSuccessAt: new Date(earlier * 1000).toISOString(),
      maxAgeHours: 36,
      days: ['2027-01-05_043000', '2027-01-04_043000'],
    });
    expect(status.runs).toEqual([
      {
        finishedAt: new Date(later * 1000).toISOString(),
        result: 'failure',
        error: 'rclone copyto failed (1)',
        warnings: [],
        day: null,
        attachments: null,
        sentFiles: null,
        sentBytes: null,
        pausedSeconds: null,
        seconds: null,
      },
      {
        finishedAt: new Date(earlier * 1000).toISOString(),
        result: 'success',
        error: null,
        warnings: ['2 attachments are in external storages'],
        day: '2027-01-05_043000',
        attachments: 1200,
        sentFiles: 3,
        sentBytes: 4096,
        pausedSeconds: 0.6,
        seconds: 42,
      },
    ]);
  });

  it('is overdue when it is too old, or when nothing ever succeeded', async () => {
    await write(record({ last_success: now() - 37 * 3600 }));
    expect((await read()).overdue).toBe(true);
    await write(
      record({ last_success: null, days: [], runs: [failure(now())] })
    );
    expect(await read()).toMatchObject({ state: 'recorded', overdue: true });
  });

  it.each([
    ['cut off', '{"version": 1, "runs": ['],
    ['empty', ''],
    ['from a later version', record({ version: 2 })],
    ['with impossible times', record({ last_success: 1e300 })],
    [
      'with a text that is too long',
      record({ runs: [{ ...failure(1), error: 'x'.repeat(301) }] }),
    ],
    ['too large', ' '.repeat(1024 * 1024 + 1)],
  ])('is called unreadable when it is %s', async (_, content) => {
    await write(content);
    expect(await read()).toMatchObject({
      state: 'unreadable',
      overdue: true,
      runs: [],
      days: null,
    });
  });

  it('is called unreadable when it is a folder or closed to the server', async () => {
    await mkdir(file);
    expect((await read()).state).toBe('unreadable');
    await rm(file, { recursive: true });
    if (process.getuid?.() === 0) return;
    await write(record());
    await chmod(file, 0);
    expect((await read()).state).toBe('unreadable');
  });

  it('passes on only what it knows', async () => {
    await write(
      record({ secret: 'a', runs: [{ ...success(now()), path: 'secret.bin' }] })
    );
    expect(JSON.stringify(await read())).not.toContain('secret');
  });
});

describe('a key for the backup status', () => {
  it('reads the status, and nothing else', async () => {
    await write(record());
    const watcher = await issued(asOperator, 'backup-status');
    const answer = await ask(watcher, api);
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toMatchObject({ state: 'recorded', overdue: false });

    const inside = `${administration}/workspaces/${workspaceId}`;
    for (const url of [
      `${administration}/workspaces`,
      `${administration}/management-keys`,
      `${inside}/users`,
      `${inside}/keys`,
      `${inside}/management-keys`,
      `${inside}/invitations`,
      `${inside}/spaces`,
    ])
      expect([url, (await ask(watcher, url)).statusCode]).toEqual([url, 403]);
    for (const url of [
      '/agent/v1/session',
      '/agent/v1/workspaces',
      `/agent/v1/workspaces/${workspaceId}/spaces`,
      screen,
      keys,
    ]) {
      const { statusCode } = await ask(watcher, url);
      expect([url, [401, 403, 404].includes(statusCode)]).toEqual([url, true]);
    }
    // The two changes that keys of more than one kind can make.
    for (const [url, role] of [
      [`${inside}/users/${userId}/role`, 'admin'],
      [`${inside}/spaces/${spaceId}/members/${userId}`, 'viewer'],
    ] as const) {
      const change = (headers: Headers) =>
        app.inject({ method: 'PATCH', url, headers, payload: { role } });
      expect((await change(watcher)).statusCode).toBe(403);
    }
  });

  it('is issued by operators for the whole server, and ends when revoked', async () => {
    await write(record());
    expect((await issue(asOwner, 'backup-status')).statusCode).toBe(403);
    expect(
      (await issue(asOperator, 'backup-status', workspaceId)).statusCode
    ).toBe(403);
    const response = (await issue(asOperator, 'backup-status')).json();
    expect(response.purpose).toBe('backup-status');
    const watcher = buildAuthHeader(response.token);
    expect((await ask(watcher, api)).statusCode).toBe(200);
    await app.inject({
      method: 'DELETE',
      url: `/client/v1/accounts/server-administration/management-keys/${response.id}`,
      headers: asOperator,
    });
    expect((await ask(watcher, api)).statusCode).toBe(403);
  });

  it('is not needed with a key for the whole server, unlike with one for a workspace', async () => {
    await write(record());
    const server = await issued(asOperator, 'access');
    const workspace = await issued(asOwner, 'access', workspaceId);
    expect((await ask(server, api)).statusCode).toBe(200);
    expect((await ask(workspace, api)).statusCode).toBe(403);
    expect((await ask({}, api)).statusCode).toBe(403);
  });

  it('is removed by a rollback, so that it never becomes a stronger one', async () => {
    const watcher = (await issue(asOperator, 'backup-status')).json().id;
    const server = (await issue(asOperator, 'access')).json().id;
    const undone = new Error('Undo');
    await expect(
      database.transaction().execute(async (tx) => {
        await addBackupStatusKeys.down!(tx);
        const left = await tx
          .selectFrom('agent_management_keys')
          .select('id')
          .where('id', 'in', [watcher, server])
          .execute();
        expect(left).toEqual([{ id: server }]);
        await addBackupStatusKeys.up(tx);
        throw undone;
      })
    ).rejects.toBe(undone);
  });
});
