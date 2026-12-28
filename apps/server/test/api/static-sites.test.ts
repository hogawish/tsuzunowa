import { createHash } from 'node:crypto';
import { utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { UserStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { config } from '@colanode/server/lib/config';
import * as access from '@colanode/server/lib/static-site/access';
import { sweepKeptSites } from '@colanode/server/lib/static-site/kept';

import { buildTestApp } from '../helpers/app';
import { setupSite, type SiteFixture } from '../helpers/static-site';
import { textOf } from '../helpers/zip';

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

const setup = () => setupSite(app);
type Fixture = SiteFixture;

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

  // Only this one gets old. Other tests share the directory.
  const { provider } = config.storage;
  const archive = path.join(
    provider.type === 'file' ? provider.directory : tmpdir(),
    'static-sites',
    `${ids[1]}.zip`
  );
  const longAgo = new Date(Date.now() - 25 * 3_600_000);
  await utimes(archive, longAgo, longAgo);
  await sweepKeptSites();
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
