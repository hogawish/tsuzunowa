import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { withCheckpoint } from './checkpoint';
import { applyPlan, withClient } from './transfer';

const target = {
  apiUrl: 'http://127.0.0.1:9876',
  workspaceId: 'workspaceid',
  userId: 'userid',
  parentId: 'parentid',
};
const config = {
  name: 'Tsuzunowa',
  avatar: '',
  version: 'preview',
  sha: 'fixture',
};

test('config discovery works before login on direct and prefixed servers', async (t) => {
  const env = process.env;
  process.env = {
    ...env,
    TSUZUNOWA_MIGRATION_EMAIL: 'fixture@example.invalid',
    TSUZUNOWA_MIGRATION_PASSWORD: 'fixture-password',
  };
  delete process.env.TSUZUNOWA_MIGRATION_TOKEN;
  t.after(() => {
    process.env = env;
  });
  for (const [prefix, webFallback] of [
    ['', false],
    ['api', false],
    ['api', true],
  ] as const) {
    await t.test(
      `prefix=${prefix} webFallback=${webFallback}`,
      async (caseTest) => {
        const seen: string[] = [];
        const base = (prefix ? '/' + prefix : '') + '/client/v1';
        const workspace = base + '/workspaces/' + target.workspaceId;
        caseTest.mock.method(
          globalThis,
          'fetch',
          async (input: URL, options: RequestInit) => {
            assert.equal(input.origin, target.apiUrl);
            assert.equal(options.redirect, 'error');
            const path = input.pathname + input.search;
            seen.push(path);
            const auth = new Headers(options.headers).get('authorization');
            if (path.endsWith('/config')) {
              assert.equal(auth, null);
              if (webFallback && path === '/config')
                return new Response('<html></html>', {
                  headers: { 'content-type': 'text/html' },
                });
              return Response.json({ ...config, pathPrefix: prefix || null });
            }
            if (path === base + '/auth/email/login') {
              assert.equal(options.method, 'POST');
              assert.equal(auth, null);
              return Response.json({
                type: 'success',
                token: 'fixture-session',
              });
            }
            assert.equal(auth, 'Bearer fixture-session');
            if (path === workspace + '/')
              return Response.json({
                id: target.workspaceId,
                user: { id: target.userId },
              });
            if (path === workspace + '/page-shares/' + target.parentId)
              return Response.json({ canEdit: true });
            if (
              path ===
              workspace + '/page-shares/' + target.parentId + '/export?offset=5'
            )
              return Response.json({ kind: 'page' });
            assert.equal(path, base + '/auth/logout');
            assert.equal(options.method, 'DELETE');
            return new Response(null, { status: 204 });
          }
        );
        await withClient(target, true, async (client) => {
          assert.equal(
            (await client.snapshot(target.parentId, 5)).kind,
            'page'
          );
        });
        assert.deepEqual(seen, [
          '/config',
          ...(webFallback ? ['/api/config'] : []),
          base + '/auth/email/login',
          workspace + '/',
          workspace + '/page-shares/' + target.parentId,
          workspace + '/page-shares/' + target.parentId + '/export?offset=5',
          base + '/auth/logout',
        ]);
      }
    );
  }
});

test('document updates are sent in batches and keep their order', async (t) => {
  const env = process.env;
  process.env = { ...env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture-session' };
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-batch-')
  );
  t.after(async () => {
    process.env = env;
    await rm(temporary, { recursive: true, force: true });
  });

  const nodeId = 'documentid';
  const batches: string[][] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: URL, options: RequestInit) => {
      const path = input.pathname;
      if (path === '/config')
        return Response.json({ ...config, pathPrefix: null });
      if (path.endsWith('/workspaces/' + target.workspaceId + '/'))
        return Response.json({
          id: target.workspaceId,
          user: { id: target.userId },
        });
      if (path.endsWith('/page-shares/' + target.parentId))
        return Response.json({ canEdit: true });
      if (path.endsWith('/mutations/')) {
        const body = JSON.parse(String(options.body)) as {
          mutations: { id: string; data: { updateId: string } }[];
        };
        batches.push(body.mutations.map((mutation) => mutation.data.updateId));
        return Response.json({
          results: body.mutations.map((mutation) => ({
            id: mutation.id,
            status: 200,
          })),
        });
      }
      return new Response(null, { status: 204 });
    }
  );

  await withCheckpoint(temporary, async (db) => {
    db.prepare(
      'INSERT INTO nodes (id,path,parent_id,attrs,created) VALUES (?,?,?,?,1)'
    ).run(nodeId, 'Doc.html', target.parentId, '{"type":"page"}');
    const insert = db.prepare(
      'INSERT INTO body_updates (node_id,position,payload) VALUES (?,?,?)'
    );
    for (let position = 0; position < 7; position++) {
      insert.run(
        nodeId,
        position,
        JSON.stringify({
          type: 'document.update',
          id: 'mutation' + position,
          createdAt: '2026-01-01T00:00:00.000Z',
          data: {
            documentId: nodeId,
            updateId: 'update' + position,
            createdAt: '2026-01-01T00:00:00.000Z',
            data: 'payload' + position,
          },
        })
      );
    }

    const operations = await withClient(target, true, (client) =>
      applyPlan(db, client, new Map(), 3, () => false)
    );

    assert.equal(operations, 7);
    // Three requests instead of seven, with every position still in sequence.
    assert.deepEqual(batches, [
      ['update0', 'update1', 'update2'],
      ['update3', 'update4', 'update5'],
      ['update6'],
    ]);
    const pending = db
      .prepare('SELECT count(*) pending FROM body_updates WHERE saved=0')
      .get() as { pending: number };
    assert.equal(pending.pending, 0);
  });
});

test('a fresh attachment is not probed before it is created', async (t) => {
  const env = process.env;
  process.env = { ...env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture-session' };
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-upload-')
  );
  t.after(async () => {
    process.env = env;
    await rm(temporary, { recursive: true, force: true });
  });

  const fileId = 'attachmentid';
  const content = Buffer.from('attachment bytes');
  const workspace = '/client/v1/workspaces/' + target.workspaceId;
  const tus = workspace + '/files/' + fileId + '/tus';
  const seen: string[] = [];
  t.mock.method(
    globalThis,
    'fetch',
    async (input: URL, options: RequestInit) => {
      const path = input.pathname;
      const method = options.method ?? 'GET';
      if (path === '/config')
        return Response.json({ ...config, pathPrefix: null });
      if (path === workspace + '/')
        return Response.json({
          id: target.workspaceId,
          user: { id: target.userId },
        });
      if (path === workspace + '/page-shares/' + target.parentId)
        return Response.json({ canEdit: true });
      seen.push(method + ' ' + path);
      if (path === tus && method === 'POST')
        return new Response(null, {
          status: 201,
          headers: { location: tus + '/upload' },
        });
      if (path === tus + '/upload' && method === 'PATCH')
        return new Response(null, {
          status: 204,
          headers: { 'upload-offset': String(content.length) },
        });
      if (path === workspace + '/files/' + fileId && method === 'GET')
        return new Response(content);
      return new Response(null, { status: 204 });
    }
  );

  await withCheckpoint(temporary, async (db) => {
    db.prepare(
      'INSERT INTO files (id,owner,path,size,location,hash) VALUES (?,?,?,?,NULL,NULL)'
    ).run(fileId, 'ownerid', 'Doc/image.png', content.length);
    const archive = new Map([
      [
        'Doc/image.png',
        {
          size: content.length,
          stream: async () => Readable.from([content]),
        },
      ],
    ]);
    const operations = await withClient(target, true, (client) =>
      applyPlan(db, client, archive, 25, () => false)
    );
    assert.equal(operations, 1);
    // No readback probe and no HEAD before the upload exists.
    assert.deepEqual(seen, [
      'POST ' + tus,
      'PATCH ' + tus + '/upload',
      'GET ' + workspace + '/files/' + fileId,
    ]);
    const saved = db
      .prepare('SELECT location, hash FROM files WHERE id=?')
      .get(fileId) as { location: string; hash: string };
    assert.equal(saved.location, tus + '/upload');
    assert.equal(saved.hash.length, 64);
  });
});
