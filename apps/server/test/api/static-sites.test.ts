import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

import type { InjectOptions } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import {
  type Block,
  generateId,
  IdType,
  type NodeAttributes,
  UserStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode } from '@colanode/server/lib/nodes';
import * as access from '@colanode/server/lib/static-site/access';
import { sweepKeptSites } from '@colanode/server/lib/static-site/kept';
import { storage } from '@colanode/server/lib/storage';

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

const disk = vi.hoisted(() => ({ free: 0.9 }));
vi.mock('node:fs/promises', async (load) => ({
  ...(await load<typeof import('node:fs/promises')>()),
  statfs: async () => ({
    blocks: 1e9,
    bsize: 1000,
    bavail: 1e9 * disk.free,
  }),
}));

const app = buildTestApp();
afterAll(() => app.close());
beforeEach(() => {
  disk.free = 0.9;
});

/** Everything in an archive, as one text for each file. */
const unpack = (zip: Buffer) => {
  let at = zip.readUInt32LE(
    zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6])) + 16
  );
  const files = new Map<string, string>();
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(
      zip.toString('utf8', at + 46, at + 46 + nameLength),
      inflateRawSync(
        zip.subarray(start, start + zip.readUInt32LE(at + 20))
      ).toString('utf8')
    );
    at += 46 + nameLength + zip.readUInt16LE(at + 30);
  }
  return files;
};
const textOf = (zip: Buffer) =>
  [...unpack(zip)].map((file) => file.join('\n')).join('\n');

let address = 10;
const setup = async () => {
  // The limits for requests count by address.
  const remoteAddress = `127.0.7.${address++}`;
  const inject = (options: InjectOptions) =>
    app.inject({ ...options, remoteAddress });
  const account = await createAccount({ name: 'Named Person' });
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    workspaceId: workspace.id,
    account,
    role: 'owner',
  });
  await createUser({
    workspaceId: workspace.id,
    account: await createAccount({ name: 'Absent Person' }),
    role: 'collaborator',
  });
  const client = buildAuthHeader(
    (await createDevice({ accountId: account.id })).token
  );
  const owner = { workspaceId: workspace.id, userId: user.id };
  const space = await createSpaceNode(owner);
  const otherSpace = await createSpaceNode(owner);
  const add = async (
    type: IdType,
    attributes: object,
    rootId = space
  ): Promise<string> => {
    const nodeId = generateId(type);
    const created = await createNode({
      ...owner,
      nodeId,
      rootId,
      attributes: attributes as NodeAttributes,
    });
    expect(created).toBeTruthy();
    return nodeId;
  };
  const addDatabase = async (parentId: string, name: string, rootId = space) =>
    add(
      IdType.Database,
      {
        type: 'database',
        parentId,
        name,
        fields: {
          state: { id: 'state', type: 'text', name: 'State', index: 'a0' },
          person: {
            id: 'person',
            type: 'collaborator',
            name: 'Assignee',
            index: 'a1',
          },
        },
      },
      rootId
    );
  const addRow = (
    databaseId: string,
    name: string,
    state: string,
    root = space
  ) =>
    add(
      IdType.Record,
      {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name,
        fields: {
          state: { type: 'text', value: state },
          person: { type: 'string_array', value: [user.id] },
        },
      },
      root
    );
  const addView = (databaseId: string, filters: object, root = space) =>
    add(
      IdType.DatabaseView,
      {
        type: 'database_view',
        parentId: databaseId,
        name: 'Open ones',
        index: 'a0',
        layout: 'table',
        filters,
      },
      root
    );

  const page = await createPageNode({
    ...owner,
    rootId: space,
    parentId: space,
    name: 'Handbook',
  });
  const child = await createPageNode({
    ...owner,
    rootId: space,
    parentId: page,
    name: 'Child page',
  });
  const table = await addDatabase(page, 'Tasks');
  await addView(table, {
    f: {
      id: 'f',
      type: 'field',
      fieldId: 'state',
      operator: 'is_equal_to',
      value: 'open',
    },
  });
  const row = await addRow(table, 'Shown row', 'open');
  await addRow(table, 'Concealed row', 'shut');
  const elsewhere = await addDatabase(otherSpace, 'Elsewhere', otherSpace);
  await addView(elsewhere, {}, otherSpace);
  await addRow(elsewhere, 'Row elsewhere', 'open', otherSpace);

  const issue = async (spaceId: string) => {
    const response = await inject({
      method: 'POST',
      url: '/client/v1/accounts/agent-keys',
      headers: client,
      payload: {
        workspaceId: workspace.id,
        name: 'export test',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: { [spaceId]: 'read' },
      },
    });
    expect(response.statusCode, response.body).toBe(201);
    return {
      id: response.json().id as string,
      headers: buildAuthHeader(response.json().token),
    };
  };
  const agentBase = `/agent/v1/workspaces/${workspace.id}`;
  const clientBase = `/client/v1/workspaces/${workspace.id}`;

  const upload = async (name: string, bytes: Buffer) => {
    const id = await add(IdType.File, {
      type: 'file',
      subtype: 'other',
      parentId: page,
      name,
      originalName: name,
      mimeType: 'text/plain',
      extension: '.txt',
      size: bytes.length,
      version: '1',
      status: 0,
    });
    const url = `${clientBase}/files/${id}/tus`;
    const tus = { ...client, 'Tus-Resumable': '1.0.0' };
    expect(
      (
        await inject({
          method: 'POST',
          url,
          headers: { ...tus, 'Upload-Length': String(bytes.length) },
        })
      ).statusCode
    ).toBeLessThan(300);
    expect(
      (
        await inject({
          method: 'PATCH',
          url,
          headers: {
            ...tus,
            'Upload-Offset': '0',
            'Content-Type': 'application/offset+octet-stream',
          },
          payload: bytes,
        })
      ).statusCode
    ).toBeLessThan(300);
    return id;
  };
  const kept = await upload('kept.txt', Buffer.from('attachment content'));
  const lost = await upload('lost.txt', Buffer.from('lost content'));
  const { path } = await database
    .selectFrom('uploads')
    .select('path')
    .where('file_id', '=', lost)
    .executeTakeFirstOrThrow();
  await storage.delete(path);

  const block = (id: string, type: string, extra: object = {}): Block =>
    ({ id, type, parentId: page, index: 'a0', ...extra }) as Block;
  const linked = generateId(IdType.Block);
  const mention = generateId(IdType.Block);
  await createDocument({
    ...owner,
    nodeId: page,
    content: {
      type: 'rich_text',
      blocks: {
        [mention]: block(mention, 'paragraph', {
          content: [
            { type: 'text', text: 'Ask ' },
            {
              type: 'mention',
              attrs: { id: 'm', target: user.id, name: 'Named Person' },
            },
          ],
        }),
        [kept]: block(kept, 'file', { index: 'a1' }),
        [lost]: block(lost, 'file', { index: 'a2' }),
        [table]: block(table, 'database', { index: 'a3' }),
        [linked]: block(linked, 'database', {
          index: 'a4',
          attrs: { inline: true, sourceDatabaseId: elsewhere },
        }),
      },
    },
  });

  return {
    inject,
    client,
    owner,
    page,
    child,
    row,
    kept,
    lost,
    otherSpace,
    issue,
    key: await issue(space),
    agentBase,
    clientBase,
  };
};
type Fixture = Awaited<ReturnType<typeof setup>>;

const ask = (
  { inject, agentBase, page, key }: Fixture,
  payload: object = { wait: 30 },
  headers = key.headers,
  node = page
) =>
  inject({
    method: 'POST',
    url: `${agentBase}/nodes/${node}/static-site`,
    headers,
    payload,
  });
const fetchFile = (
  { inject, agentBase, key }: Fixture,
  id: string,
  headers: Record<string, string> = key.headers
) => inject({ url: `${agentBase}/static-sites/${id}/file`, headers });

let shared: Fixture;
beforeAll(async () => {
  shared = await setup();
});

it('gives a key a small export in one request, with what it may read', async () => {
  const response = await ask(shared, { wait: 30, download: true });
  expect(response.statusCode, response.body.slice(0, 300)).toBe(200);
  expect(response.headers['content-type']).toBe('application/zip');
  const text = textOf(response.rawPayload);
  for (const name of [
    'Handbook',
    'Child page',
    'Shown row',
    'attachment cont',
    'Named Person',
  ])
    expect(text).toContain(name);
  for (const name of [
    'Concealed row',
    'Elsewhere',
    'Row elsewhere',
    'lost content',
    // Of people, only the names of those on a page.
    'Absent Person',
    '@example',
    shared.owner.userId,
  ])
    expect(text).not.toContain(name);
  expect(JSON.parse(String(response.headers['x-export-missing']))).toEqual({
    complete: false,
    unreadableAttachments: 1,
    attachmentsOverSize: 0,
    attachmentBytesOverSize: 0,
    unreadableDatabases: 1,
    namesOfPeople: false,
  });
});

it('tells what is in it and what is missing, and lets it be fetched', async () => {
  const { inject, agentBase, key, page, lost } = shared;
  const asked = await ask(shared, {});
  expect(asked.statusCode, asked.body).toBe(202);
  const { id } = asked.json();
  const url = `${agentBase}/static-sites/${id}`;
  const done = await inject({ url: `${url}?wait=30`, headers: key.headers });
  expect(done.json()).toMatchObject({
    id,
    state: 'done',
    contents: {
      pages: 2,
      databases: 1,
      rows: 1,
      attachments: 1,
      namesOfPeople: 1,
    },
    missing: {
      complete: false,
      attachments: [{ pageId: page, fileId: lost, file: 'lost.txt' }],
    },
  });
  const { size, sha256, expiresAt } = done.json().file;
  expect(Date.parse(expiresAt) - Date.now()).toBeLessThanOrEqual(86_400_000);

  const whole = await fetchFile(shared, id);
  expect(whole.statusCode).toBe(200);
  expect(whole.rawPayload.length).toBe(size);
  expect(Number(whole.headers['content-length'])).toBe(size);
  expect(createHash('sha256').update(whole.rawPayload).digest('hex')).toBe(
    sha256
  );
  const rest = await fetchFile(shared, id, {
    ...key.headers,
    Range: 'bytes=100-',
  });
  expect(rest.statusCode).toBe(206);
  expect(rest.rawPayload.equals(whole.rawPayload.subarray(100))).toBe(true);
  const many = await Promise.all(
    Array.from({ length: 40 }, () => fetchFile(shared, id))
  );
  expect(many.every(({ statusCode }) => statusCode === 200)).toBe(true);
  const beyond = { ...key.headers, Range: `bytes=${size}-` };
  expect((await fetchFile(shared, id, beyond)).statusCode).toBe(416);

  const events = await database
    .selectFrom('agent_key_events')
    .select('action')
    .where('key_id', '=', key.id)
    .execute();
  const actions = events.map(({ action }) => action);
  expect(actions).toContain('static-site.request');
  expect(actions).toContain('static-site.download');
});

it('leaves attachments out when asked to, and says so', async () => {
  const done = await ask(shared, { wait: 30, attachments: 'none' });
  expect(done.json().contents.attachments).toBe(0);
  expect(done.json().missing.attachmentsOverSize).toBe(2);
  // Whether one can be read is only found out by reading it.
  expect(done.json().missing.attachments).toEqual([]);
});

it('belongs to the key that asked for it', async () => {
  const fixture = await setup();
  const { inject, clientBase, client, page, otherSpace, issue } = fixture;
  const { id } = (await ask(fixture)).json();
  const twin = await issue(otherSpace);
  expect((await fetchFile(fixture, id, twin.headers)).statusCode).toBe(404);
  expect((await ask(fixture, {}, twin.headers)).statusCode).toBe(404);
  expect((await fetchFile(shared, id)).statusCode).toBe(404);
  const list = await inject({
    url: `${clientBase}/page-shares/${page}/static-site`,
    headers: client,
  });
  expect(list.json()).toEqual({ exports: [] });

  await inject({
    method: 'DELETE',
    url: `/client/v1/accounts/agent-keys/${fixture.key.id}`,
    headers: client,
  });
  await database
    .updateTable('agent_keys')
    .set({ revoked_at: new Date() })
    .where('id', '=', fixture.key.id)
    .execute();
  expect((await fetchFile(fixture, id)).statusCode).toBe(404);
});

it('is not handed out once something in it is closed to the key', async () => {
  const fixture = await setup();
  const { id } = (await ask(fixture)).json();
  expect((await fetchFile(fixture, id)).statusCode).toBe(200);
  // Moved to a Space the key has no access to.
  await database
    .updateTable('nodes')
    .set({
      root_id: fixture.otherSpace,
      attributes: JSON.stringify({
        type: 'page',
        name: 'Child page',
        parentId: fixture.otherSpace,
      }),
    })
    .where('id', '=', fixture.child)
    .execute();
  const refused = await fetchFile(fixture, id);
  expect(refused.statusCode).toBe(403);
  expect(refused.json().message).toContain('may not read');
});

it('is still handed out when something in it was only deleted', async () => {
  const fixture = await setup();
  const { id } = (await ask(fixture)).json();
  await database.deleteFrom('nodes').where('id', '=', fixture.child).execute();
  expect((await fetchFile(fixture, id)).statusCode).toBe(200);
  // What was above it says whether the key could still have read it.
  await database
    .updateTable('nodes')
    .set({
      root_id: fixture.otherSpace,
      attributes: JSON.stringify({
        type: 'page',
        name: 'Handbook',
        parentId: fixture.otherSpace,
      }),
    })
    .where('id', '=', fixture.page)
    .execute();
  expect((await fetchFile(fixture, id)).statusCode).toBe(403);
});

it('asks one rule about each attachment, now and when it is fetched', async () => {
  const fixture = await setup();
  const { id } = (await ask(fixture)).json();
  const original = access.readAsAgent;
  const rule = vi
    .spyOn(access, 'readAsAgent')
    .mockImplementation((...input) => ({
      ...original(...input),
      canTakeFile: async ({ tree }) => tree.at(-1)?.id !== fixture.kept,
    }));
  try {
    expect((await fetchFile(fixture, id)).statusCode).toBe(403);
    const next = await ask(fixture, { wait: 30, download: true });
    expect(textOf(next.rawPayload)).not.toContain('attachment content');
    expect(textOf(next.rawPayload)).toContain('Downloading it is not allowed');
  } finally {
    rule.mockRestore();
  }
});

it('can be deleted, and only so many are kept', async () => {
  const fixture = await setup();
  const { inject, agentBase, key } = fixture;
  const ids = [];
  for (let count = 0; count < 5; count++)
    ids.push((await ask(fixture)).json().id);
  const refused = await ask(fixture);
  expect(refused.statusCode).toBe(409);
  const remove = () =>
    inject({
      method: 'DELETE',
      url: `${agentBase}/static-sites/${ids[0]}`,
      headers: key.headers,
    });
  expect((await remove()).statusCode).toBe(204);
  expect((await remove()).statusCode).toBe(404);
  expect((await fetchFile(fixture, ids[0])).statusCode).toBe(404);
  expect((await ask(fixture)).statusCode).toBe(200);

  await sweepKeptSites(Date.now() + 25 * 3_600_000);
  expect((await fetchFile(fixture, ids[1])).statusCode).toBe(404);
});

it('refuses before it starts when the disk is running low', async () => {
  const fixture = await setup();
  disk.free = 0.05;
  const refused = await ask(fixture);
  expect(refused.statusCode).toBe(507);
  expect(refused.json().message).toContain('disk space');
  // Enough to begin with, and not for what has been found.
  disk.free = 0.10002;
  const stopped = await ask(fixture);
  expect(stopped.json()).toMatchObject({ state: 'failed' });
  expect(stopped.json().error).toContain('disk space');
});

it('keeps an export for a person, who fetches it with a ticket', async () => {
  const fixture = await setup();
  const { inject, clientBase, client, page, owner } = fixture;
  const base = `${clientBase}/page-shares/${page}/static-site`;
  const asked = await inject({
    method: 'POST',
    url: base,
    headers: client,
    payload: { keep: true },
  });
  expect(asked.statusCode, asked.body).toBe(200);
  const { id } = asked.json();
  await vi.waitFor(
    async () => {
      const list = await inject({ url: base, headers: client });
      expect(list.json().exports).toMatchObject([
        { id, progress: { state: 'done' } },
      ]);
    },
    { timeout: 10_000 }
  );
  const ticket = async () => {
    const response = await inject({
      method: 'POST',
      url: `${base}/${id}/ticket`,
      headers: client,
    });
    expect(response.statusCode, response.body).toBe(200);
    return `/client/v1/static-sites/${response.json().ticket}`;
  };
  const url = await ticket();
  const file = await inject({ url });
  expect(file.statusCode).toBe(200);
  // A person sees all they may open, and who people are.
  const text = textOf(file.rawPayload);
  expect(text).toContain('Row elsewhere');
  expect(text).toContain('Named Person');
  expect(text).not.toContain('Concealed row');
  expect((await inject({ url })).statusCode).toBe(404);

  // Written while it is sent, as before.
  const direct = await inject({
    method: 'POST',
    url: base,
    headers: client,
    payload: {},
  });
  const sent = await inject({
    url: `/client/v1/static-sites/${direct.json().ticket}`,
  });
  expect(textOf(sent.rawPayload)).toContain('Row elsewhere');

  const late = await ticket();
  await database
    .updateTable('users')
    .set({ status: UserStatus.Removed })
    .where('id', '=', owner.userId)
    .execute();
  expect((await inject({ url: late })).statusCode).toBe(404);
});
