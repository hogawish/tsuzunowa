import { promises as fs } from 'node:fs';
import path from 'node:path';

import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

// The settings are global to a database, and the storages to a configuration.
// Use separate ones so that parallel tests cannot change them.
const directory = await vi.hoisted(async () => {
  const { default: pg } = await import('pg');
  const { mkdtempSync, mkdirSync, readFileSync, writeFileSync } =
    await import('node:fs');
  const { tmpdir } = await import('node:os');
  const url = new URL(process.env.POSTGRES_URL!);
  if (url.pathname !== '/colanode_test')
    throw new Error('Expected test database');
  const name = 'server_storage_' + process.pid;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    await admin.query('CREATE DATABASE "' + name + '"');
  } finally {
    await admin.end();
  }
  url.pathname = '/' + name;
  process.env.POSTGRES_URL = url.toString();
  const directory = mkdtempSync(tmpdir() + '/server-storage-');
  mkdirSync(directory + '/server');
  mkdirSync(directory + '/outside');
  const config = JSON.parse(readFileSync(process.env.CONFIG!, 'utf8'));
  config.storage.provider.directory = directory + '/server';
  config.storage.external = [
    {
      id: 'files',
      provider: { type: 'file', directory: directory + '/outside' },
    },
    {
      id: 'absent',
      provider: { type: 'file', directory: directory + '/absent' },
    },
  ];
  config.storage.transfer = { identityDirectory: directory + '/identity' };
  writeFileSync(directory + '/config.json', JSON.stringify(config));
  process.env.CONFIG = directory + '/config.json';
  return directory;
});

/** What the disk of the server looks like, and whether "outside" is on it. */
const disk = vi.hoisted(() => ({
  room: null as { totalBytes: number; freeBytes: number } | null,
  outsideIsElsewhere: false,
}));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    stat: async (path: string) => {
      const found = await real.stat(path);
      if (disk.outsideIsElsewhere && path.endsWith('/outside')) found.dev++;
      return found;
    },
    statfs: async (path: string) =>
      disk.room
        ? {
            bsize: 1,
            blocks: disk.room.totalBytes,
            bavail: disk.room.freeBytes,
          }
        : real.statfs(path),
  };
});

import {
  generateId,
  IdType,
  serverStorageOverviewSchema,
  type StorageRule,
  storageRulePreviewSchema,
  usageOverviewSchema,
  usageSeriesSchema,
} from '@colanode/core';
import { database, migrate } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import {
  checksDone,
  checkTimes,
} from '@colanode/server/lib/storage/external/check';
import { setDiskLow } from '@colanode/server/lib/storage/external/room';
import { readCapacity } from '@colanode/server/lib/usage/capacity';
import { saveCapacity } from '@colanode/server/lib/usage/history';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const base = '/client/v1/accounts/server-administration/storage/';
const originalOperators = config.administration.operatorAccountIds;
const outside = path.join(directory, 'outside');
const rule: StorageRule = {
  workspaces: 'all',
  kinds: null,
  minBytes: 0,
  storageId: 'files',
};

beforeAll(async () => {
  await migrate();
});
afterEach(async () => {
  setDiskLow(false);
  disk.room = null;
  disk.outsideIsElsewhere = false;
  config.administration.operatorAccountIds = originalOperators;
  await sql`TRUNCATE storage_links, storage_transfers, storage_deletions,
    storage_checks, storage_check_files, uploads, usage_capacity`.execute(
    database
  );
  await sql`UPDATE storage_settings
    SET enabled = false, rules = '[]', version = 0, updated_by = NULL`.execute(
    database
  );
  await fs.rm(outside, { recursive: true, force: true });
  await fs.mkdir(outside);
});
afterAll(async () => {
  await app.close();
  await fs.rm(directory, { recursive: true, force: true });
});

const signIn = async () => {
  const account = await createAccount();
  const device = await createDevice({ accountId: account.id });
  return { account, headers: buildAuthHeader(device.token) };
};
const signInOperator = async () => {
  const operator = await signIn();
  config.administration.operatorAccountIds = [operator.account.id];
  const { headers } = operator;
  return {
    ...operator,
    read: async () => {
      const response = await app.inject({ url: base, headers });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      return serverStorageOverviewSchema.parse(response.json());
    },
    save: (enabled: boolean, rules: StorageRule[], expectedVersion: number) =>
      app.inject({
        method: 'PATCH',
        url: base,
        headers,
        payload: { enabled, rules, expectedVersion },
      }),
    register: (
      id: string,
      action: 'register' | 'check' | 'repair' | 'resume' = 'register',
      payload: Record<string, unknown> = {}
    ) =>
      app.inject({
        method: 'POST',
        url: `${base}storages/${id}/${action}`,
        headers,
        payload,
      }),
  };
};
const ruledOut = { originalCannotWrite: true };
const addUpload = async (
  workspaceId: string,
  size: number,
  values: { storage_id?: string; mime_type?: string } = {}
) => {
  const fileId = generateId(IdType.File);
  await database
    .insertInto('uploads')
    .values({
      file_id: fileId,
      upload_id: fileId,
      workspace_id: workspaceId,
      root_id: 'root',
      mime_type: 'video/mp4',
      size,
      path: 'files/' + fileId,
      version_id: 'version',
      created_at: new Date(),
      created_by: 'someone',
      uploaded_at: new Date(),
      ...values,
    })
    .execute();
  return fileId;
};

it('is only for server operators, on every path', async () => {
  const operator = await signInOperator();
  const owner = await signIn();
  const workspace = await createWorkspace({ createdBy: owner.account.id });
  await createUser({
    workspaceId: workspace.id,
    account: owner.account,
    role: 'owner',
  });
  const member = await createUser({
    workspaceId: workspace.id,
    account: operator.account,
    role: 'owner',
  });
  const space = await createSpaceNode({
    workspaceId: workspace.id,
    userId: member.id,
  });
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const issue = async (url: string, payload: object) => {
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/' + url,
      headers: operator.headers,
      payload,
    });
    expect(response.statusCode, response.body).toBe(201);
    return buildAuthHeader(response.json().token);
  };
  // Refused even though the operator issued it.
  const agentKey = await issue('agent-keys', {
    workspaceId: workspace.id,
    name: 'test',
    expiresAt,
    scopes: { [space]: 'read' },
    allowWorkspaceCreation: false,
    allowSpaceCreation: false,
  });
  const managementKey = await issue('agent-management-keys', {
    workspaceId: null,
    name: 'manager',
    expiresAt,
  });
  const calls = [
    { method: 'GET', url: base },
    { method: 'POST', url: base + 'preview', payload: { rules: [] } },
    {
      method: 'PATCH',
      url: base,
      payload: { enabled: true, rules: [], expectedVersion: 0 },
    },
    { method: 'POST', url: base + 'storages/files/register', payload: {} },
    { method: 'POST', url: base + 'storages/files/check', payload: {} },
    { method: 'POST', url: base + 'storages/files/repair', payload: {} },
    {
      method: 'POST',
      url: base + 'storages/files/resume',
      payload: ruledOut,
    },
  ] as const;
  for (const call of calls) {
    const status = async (headers?: Record<string, string>) =>
      (await app.inject({ ...call, headers })).statusCode;
    expect(await status()).toBe(401);
    expect(await status((await signIn()).headers)).toBe(403);
    // Owning a Workspace does not open it.
    expect(await status(owner.headers)).toBe(403);
    expect(await status(agentKey)).toBe(401);
    expect(await status(managementKey)).toBe(401);
  }
  expect(await fs.readdir(outside)).toEqual([]);
  expect((await operator.read()).enabled).toBe(false);
  for (const call of calls) {
    expect(
      (await app.inject({ ...call, headers: operator.headers })).statusCode
    ).toBe(200);
    await checksDone();
  }
});

it('registers a storage, then lets a rule name it', async () => {
  const { account, read, save, register } = await signInOperator();
  expect(await read()).toMatchObject({
    enabled: false,
    rules: [],
    updatedBy: null,
    storages: [
      { id: 'files', type: 'file', movable: true, registered: false },
      { id: 'absent', registered: false, connection: null },
    ],
  });
  const refused = await save(true, [rule], 0);
  expect(refused.statusCode).toBe(400);
  expect(refused.json().message).toMatch(/not registered/);

  expect((await register('files')).statusCode).toBe(200);
  expect((await register('files')).json().message).toMatch(/already regist/);
  expect((await register('unknown')).statusCode).toBe(404);
  // The server creates an empty directory at the start.
  await fs.rm(path.join(directory, 'absent'), { recursive: true });
  const absent = await register('absent');
  expect(absent.statusCode).toBe(409);
  expect(absent.json().message).toContain('ENOENT');
  expect(absent.body).not.toContain(directory);

  expect((await save(true, [rule], 0)).statusCode).toBe(200);
  const overview = await read();
  expect(overview).toMatchObject({
    enabled: true,
    rules: [rule],
    version: 1,
    updatedBy: account.name,
    storages: [{ registered: true, connection: 'ok', onUploadDisk: true }, {}],
  });
  // Where the storages are stays in the configuration.
  expect(JSON.stringify(overview)).not.toContain(directory);

  expect((await save(false, [], 0)).statusCode).toBe(409);
  expect((await save(false, [], 1)).statusCode).toBe(200);
});

it('only reads until it is confirmed as the server that writes', async () => {
  const { headers, read, register } = await signInOperator();
  await register('files');
  expect((await read()).storages[0]).toMatchObject({ confirmed: true });

  // As on another machine: the proof is not there.
  await fs.rm(path.join(directory, 'identity'), { recursive: true });
  const readOnly = await read();
  expect(readOnly.storages[0]).toMatchObject({
    registered: true,
    connection: 'ok',
    confirmed: false,
  });
  // There is no way around the check, on the page or by hand.
  expect(readOnly.storages[0]!.canResume).toBe(false);
  expect((await register('files', 'resume')).json().message).toContain(
    'Check the storage first'
  );
  const old = await app.inject({
    method: 'POST',
    url: base + 'storages/files/confirm',
    headers,
    payload: {},
  });
  expect(old.statusCode).toBe(404);
  const { watchMs } = checkTimes;
  checkTimes.watchMs = 0;
  try {
    await register('files', 'check');
    await checksDone();
  } finally {
    checkTimes.watchMs = watchMs;
  }
  // Another server at work is a reason to refuse, for both of them.
  await sql`UPDATE storage_checks SET other_server = true`.execute(database);
  expect((await read()).storages[0]!.canResume).toBe(false);
  expect(
    (await register('files', 'resume', ruledOut)).json().message
  ).toContain('Stop that server first');
  await sql`UPDATE storage_checks SET other_server = false`.execute(database);
  expect((await read()).storages[0]!.canResume).toBe(true);

  // Nothing was seen of the other one, which does not prove that it is gone.
  for (const said of [{}, { originalCannotWrite: false }]) {
    const unsaid = await register('files', 'resume', said);
    expect(unsaid.statusCode).toBe(409);
    expect(unsaid.json().message).toContain('can no longer write to it');
  }
  expect((await read()).storages[0]).toMatchObject({ confirmed: false });

  const { transfer } = config.storage;
  const { identityDirectory } = transfer;
  transfer.identityDirectory = undefined;
  try {
    const overview = await read();
    expect(overview.hasIdentityDirectory).toBe(false);
    expect(overview.storages[0]).toMatchObject({
      confirmed: false,
      canResume: false,
    });
    const refused = await register('files', 'resume', ruledOut);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().message).toContain('identityDirectory');
  } finally {
    transfer.identityDirectory = identityDirectory;
  }
  expect((await register('files', 'resume', ruledOut)).statusCode).toBe(200);
  expect((await read()).storages[0]).toMatchObject({ confirmed: true });
});

it('checks a storage and shows what is missing', async () => {
  const { account, read, register } = await signInOperator();
  await register('files');
  for (const early of ['repair', 'resume'] as const)
    expect((await register('files', early)).json().message).toContain(
      'Check the storage first'
    );
  const workspace = await createWorkspace({ createdBy: account.id });
  await addUpload(workspace.id, 10, { storage_id: 'files' });
  expect((await register('files', 'check')).statusCode).toBe(200);
  await checksDone();
  const [storage] = (await read()).storages;
  expect(storage).toMatchObject({
    canResume: false,
    check: {
      state: 'done',
      error: null,
      found: 0,
      lost: [{ workspaceId: workspace.id, files: 1 }],
    },
  });
  expect(storage!.check!.lost[0]!.fileIds).toHaveLength(1);
});

it('refuses a storage that belongs to another server', async () => {
  const { register } = await signInOperator();
  await register('files');
  await sql`TRUNCATE storage_links`.execute(database);
  expect((await register('files')).json().message).toMatch(
    /already belongs to a Tsuzunowa server/
  );
});

it('only counts on room that a move really frees', async () => {
  const mb = 1024 ** 2;
  const { read, save, register } = await signInOperator();
  await register('files');
  await save(true, [rule], 0);
  const workspace = await createWorkspace({ createdBy: 'someone' });
  const fileId = await addUpload(workspace.id, 10 * mb);
  const place = {
    file_id: fileId,
    version_id: 'version',
    workspace_id: workspace.id,
    object_key: 'files/' + fileId,
  };
  await database
    .insertInto('storage_transfers')
    .values({
      ...place,
      id: crypto.randomUUID(),
      upload_id: fileId,
      from_storage_id: 'primary',
      to_storage_id: 'files',
      status: 'pending',
      size: String(10 * mb),
    })
    .execute();
  disk.room = { totalBytes: 64 * mb, freeBytes: 14 * mb };
  setDiskLow(true);

  // Waiting to move within the disk: the copy takes what the original frees.
  const same = await read();
  expect(same.storages[0]).toMatchObject({
    onUploadDisk: true,
    waiting: { files: 1, bytes: 10 * mb },
  });
  expect(same.disk).toEqual({
    totalBytes: 64 * mb,
    freeBytes: 14 * mb,
    floorBytes: 20 * mb,
    uploadsWait: true,
    freeable: { files: 0, bytes: 0 },
  });

  // Waiting to move to another disk.
  disk.outsideIsElsewhere = true;
  const other = await read();
  expect(other.storages[0]!.onUploadDisk).toBe(false);
  expect(other.disk!.freeable).toEqual({ files: 1, bytes: 10 * mb });

  // Moved: the copy that is left on the server goes, on whichever disk.
  await sql`UPDATE storage_transfers
    SET status = 'done', finished_at = now()`.execute(database);
  await sql`UPDATE uploads SET storage_id = 'files'`.execute(database);
  await database
    .insertInto('storage_deletions')
    .values({
      ...place,
      storage_id: 'primary',
      reason: 'moved',
      delete_after: new Date(Date.now() + 86_400_000),
    })
    .execute();
  for (const outsideIsElsewhere of [true, false]) {
    disk.outsideIsElsewhere = outsideIsElsewhere;
    expect((await read()).disk!.freeable).toEqual({
      files: 1,
      bytes: 10 * mb,
    });
  }
});

it('says why a storage is not used, and what is stuck', async () => {
  const { read, save, register } = await signInOperator();
  await register('files');
  await save(true, [rule], 0);
  const workspace = await createWorkspace({ createdBy: 'someone' });
  await addUpload(workspace.id, 30, { storage_id: 'files' });
  await addUpload(workspace.id, 5, { storage_id: 'forgotten' });
  const [waiting, failed, deleted] = [
    await addUpload(workspace.id, 10),
    await addUpload(workspace.id, 20),
    'gone',
  ];
  for (const [fileId, status, size] of [
    [waiting, 'pending', 10],
    [failed, 'failed', 20],
    [deleted, 'failed', 40],
  ] as const)
    await database
      .insertInto('storage_transfers')
      .values({
        id: crypto.randomUUID(),
        file_id: fileId,
        upload_id: fileId,
        version_id: 'version',
        workspace_id: workspace.id,
        from_storage_id: 'primary',
        to_storage_id: 'files',
        object_key: 'files/' + fileId,
        status,
        size: String(size),
        last_error: status === 'failed' ? 'FILE_TOO_LARGE' : 'ENOSPC',
      })
      .execute();
  setDiskLow(true);
  disk.outsideIsElsewhere = true;
  const before = await read();
  expect(before.storages[0]).toMatchObject({
    connection: 'ok',
    stored: { files: 1, bytes: 30 },
    waiting: { files: 1, bytes: 10 },
    // A file that was deleted since is no longer a problem.
    problems: [
      { code: 'ENOSPC', files: 1, final: false },
      { code: 'FILE_TOO_LARGE', files: 1, final: true },
    ],
  });
  expect(before.storages[2]).toMatchObject({
    id: 'forgotten',
    type: null,
    stored: { files: 1, bytes: 5 },
  });
  expect(before.disk).toMatchObject({
    uploadsWait: true,
    freeable: { files: 1, bytes: 10 },
  });

  // Not mounted: nothing can be freed until it is back.
  await fs.rename(outside, outside + '-away');
  await fs.mkdir(outside);
  const after = await read();
  expect(after.storages[0]!.connection).toBe('marker_missing');
  expect(after.disk!.freeable).toEqual({ files: 0, bytes: 0 });
  await fs.rm(outside + '-away', { recursive: true });

  await sql`UPDATE storage_links
    SET stop_reason = 'NUMBER_IS_BEHIND'`.execute(database);
  expect((await read()).storages[0]!.stopReason).toBe('NUMBER_IS_BEHIND');
});

it('counts what would fit each rule, and moves nothing', async () => {
  const { headers } = await signInOperator();
  const [one, two] = [
    await createWorkspace({ createdBy: 'someone' }),
    await createWorkspace({ createdBy: 'someone' }),
  ];
  await addUpload(one.id, 100);
  await addUpload(one.id, 1);
  await addUpload(two.id, 200, { mime_type: 'application/pdf' });
  await addUpload(two.id, 300, { storage_id: 'files' });
  const response = await app.inject({
    method: 'POST',
    url: base + 'preview',
    headers,
    payload: {
      rules: [
        { ...rule, workspaces: { only: [two.id] }, kinds: ['pdf'] },
        { ...rule, minBytes: 50 },
      ],
    },
  });
  expect(storageRulePreviewSchema.parse(response.json())).toEqual({
    rules: [
      { files: 1, bytes: 200 },
      { files: 2, bytes: 400 },
    ],
    unmatched: { files: 1, bytes: 1 },
  });
  expect(
    await database.selectFrom('storage_transfers').selectAll().execute()
  ).toEqual([]);
});

it('tells apart in the usage what is on the server and what is not', async () => {
  const { headers } = await signInOperator();
  const workspace = await createWorkspace({ createdBy: 'someone' });
  await addUpload(workspace.id, 100);
  const moved = await addUpload(workspace.id, 30, { storage_id: 'files' });
  await addUpload(workspace.id, 7, { storage_id: 'files' });
  await sql`INSERT INTO storage_deletions (storage_id, object_key, file_id,
      version_id, workspace_id, reason, delete_after)
    VALUES ('primary', 'files/a', ${moved}, 'version', ${workspace.id},
      'moved', now())`.execute(database);

  const day = 86_400_000;
  const now = Date.now();
  // Ten more bytes a day arrive, and nine of them are moved.
  for (const days of [4, 0])
    await database.transaction().execute(async (tx) => {
      const rows = await readCapacity(tx);
      const total = rows.find((row) => !row.workspaceId)!;
      expect(total).toMatchObject({ fileBytes: '137', movedFileBytes: '37' });
      await saveCapacity(
        tx,
        rows.map((row) => ({
          ...row,
          fileBytes: String(Number(row.fileBytes) - days * 10),
          movedFileBytes: String(Number(row.movedFileBytes) - days * 9),
        })),
        new Date(now - days * day)
      );
    });

  const usage = base.replace('storage', 'usage');
  const overview = usageOverviewSchema.parse(
    (await app.inject({ url: usage, headers })).json()
  );
  expect(overview.attachments).toEqual({
    serverFiles: 1,
    serverBytes: 100,
    movedFiles: 2,
    movedBytes: 37,
    keptCopyBytes: 30,
  });
  expect(overview.current).toMatchObject({
    fileBytes: 137,
    movedFileBytes: 37,
  });
  expect(overview.growth.week).toMatchObject({
    attachmentBytesPerDay: 10,
    serverAttachmentBytesPerDay: 1,
  });
  const series = usageSeriesSchema.parse(
    (
      await app.inject({
        url: `${usage}series?range=24h&workspaceId=${workspace.id}`,
        headers,
      })
    ).json()
  );
  expect(series.capacity.at(-1)).toMatchObject({
    fileBytes: 137,
    movedFileBytes: 37,
  });
});
