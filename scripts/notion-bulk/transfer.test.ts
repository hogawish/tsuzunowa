import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { withCheckpoint } from './checkpoint';
import type { ApplyProgress } from './transfer';
import {
  applyPlan,
  oversizedAttachments,
  attempt,
  HttpError,
  transient,
  withClient,
} from './transfer';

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

test('document updates are batched and retry the same ordered updates', async (t) => {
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
        if (batches.length === 2) return new Response(null, { status: 503 });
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
      applyPlan(
        db,
        client,
        new Map(),
        3,
        () => false,
        Infinity,
        false,
        4,
        undefined,
        30_000,
        Date.now,
        [0]
      )
    );

    assert.equal(operations, 7);
    // Three distinct batches, replaying the second without advancing its cursor.
    assert.deepEqual(batches, [
      ['update0', 'update1', 'update2'],
      ['update3', 'update4', 'update5'],
      ['update3', 'update4', 'update5'],
      ['update6'],
    ]);
    const pending = db
      .prepare('SELECT count(*) pending FROM body_updates WHERE saved=0')
      .get() as { pending: number };
    assert.equal(pending.pending, 0);
  });
});

test('apply says where it is and how long it waited on the server', async (t) => {
  const env = process.env;
  process.env = { ...env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture-session' };
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-progress-')
  );
  t.after(async () => {
    process.env = env;
    await rm(temporary, { recursive: true, force: true });
  });

  let limited = false;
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
        if (!limited) {
          limited = true;
          return new Response(null, {
            status: 429,
            headers: { 'retry-after': '1' },
          });
        }
        const body = JSON.parse(String(options.body)) as {
          mutations: { id: string }[];
        };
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
    const insert = db.prepare(
      'INSERT INTO nodes (id,path,parent_id,attrs,created) VALUES (?,?,?,?,0)'
    );
    for (let index = 0; index < 6; index++)
      insert.run(
        'node' + index,
        'Page' + index + '.html',
        target.parentId,
        JSON.stringify({
          type: 'page',
          name: 'Page' + index,
          parentId: target.parentId,
        })
      );

    const reports: ApplyProgress[] = [];
    const operations = await withClient(target, true, (client) =>
      applyPlan(
        db,
        client,
        new Map(),
        2,
        () => false,
        undefined,
        false,
        4,
        (state) => reports.push(state),
        0
      )
    );

    assert.equal(operations, 6);
    // One report per batch, so the run can be read while it is running.
    assert.equal(reports.length, 3);
    assert.deepEqual(
      reports.map(({ phase, done, total }) => [phase, done, total]),
      [
        ['nodes', 2, 6],
        ['nodes', 4, 6],
        ['nodes', 6, 6],
      ]
    );
    // The wait the server imposed is counted apart from the work itself.
    const last = reports.at(-1)!;
    assert.equal(last.rateLimitWaits, 1);
    assert.ok(last.rateLimitWaitMs >= 1000);
    // The first report has nothing to measure a rate from; later ones do.
    assert.equal(reports[0]!.remainingMs, null);
    assert.equal(typeof reports[1]!.remainingMs, 'number');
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

test('attachment upload resumes from its persisted intent and server offset', async (t) => {
  const env = process.env;
  process.env = { ...env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture-session' };
  t.after(() => {
    process.env = env;
  });

  const fileId = 'attachmentid';
  const path = 'Doc/image.png';
  const content = Buffer.from('attachment bytes');
  const hash = createHash('sha256').update(content).digest('hex');
  const workspace = '/client/v1/workspaces/' + target.workspaceId;
  const download = workspace + '/files/' + fileId;
  const tus = download + '/tus';
  const archive = new Map([
    [
      path,
      { size: content.length, stream: async () => Readable.from([content]) },
    ],
  ]);

  for (const scenario of [
    'creation',
    'partial PATCH',
    'final PATCH',
  ] as const) {
    await t.test('lost response after ' + scenario, async (caseTest) => {
      const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-bulk-resume-'));
      caseTest.after(() => rm(temporary, { recursive: true, force: true }));

      let uploaded = Buffer.alloc(0);
      let postCount = 0;
      let interrupted = false;
      const seen: string[] = [];
      caseTest.mock.method(
        globalThis,
        'fetch',
        async (input: URL, options: RequestInit) => {
          const method = options.method ?? 'GET';
          assert.equal(input.origin, target.apiUrl);
          if (input.pathname === '/config')
            return Response.json({ ...config, pathPrefix: null });
          if (input.pathname === workspace + '/')
            return Response.json({
              id: target.workspaceId,
              user: { id: target.userId },
            });
          if (input.pathname === workspace + '/page-shares/' + target.parentId)
            return Response.json({ canEdit: true });

          seen.push(method + ' ' + input.pathname);
          if (input.pathname === tus && method === 'POST') {
            assert.equal(++postCount, 1, 'do not recreate the server upload');
            if (scenario === 'creation') {
              interrupted = true;
              throw new Error('response lost');
            }
            return new Response(null, {
              status: 201,
              headers: { location: tus },
            });
          }
          if (input.pathname === download && method === 'GET')
            return uploaded.length === content.length
              ? new Response(uploaded)
              : new Response(null, { status: 404 });
          if (input.pathname === tus && method === 'HEAD') {
            assert.equal(postCount, 1);
            return new Response(null, {
              headers: { 'upload-offset': String(uploaded.length) },
            });
          }
          assert.equal(input.pathname, tus);
          assert.equal(method, 'PATCH');
          assert.equal(
            new Headers(options.headers).get('upload-offset'),
            String(uploaded.length)
          );
          assert(options.body instanceof Uint8Array);
          const bytes = Buffer.from(options.body);
          assert.deepEqual(bytes, content.subarray(uploaded.length));
          if (!interrupted) {
            uploaded =
              scenario === 'partial PATCH' ? bytes.subarray(0, 5) : bytes;
            interrupted = true;
            throw new Error('response lost');
          }
          uploaded = Buffer.concat([uploaded, bytes]);
          return new Response(null, {
            status: 204,
            headers: { 'upload-offset': String(uploaded.length) },
          });
        }
      );

      const apply = () =>
        withCheckpoint(temporary, (db) =>
          withClient(target, true, (client) =>
            applyPlan(db, client, archive, 25, () => false)
          )
        );
      const readFile = () =>
        withCheckpoint(temporary, async (db) =>
          db
            .prepare(
              'SELECT upload_started, location, hash, verified FROM files WHERE id=?'
            )
            .get(fileId)
        );
      await withCheckpoint(temporary, async (db) => {
        db.prepare(
          'INSERT INTO files (id,owner,path,size) VALUES (?,?,?,?)'
        ).run(fileId, 'ownerid', path, content.length);
      });
      await assert.rejects(apply, /response lost/);
      assert.deepEqual(
        { ...(await readFile()) },
        {
          upload_started: 1,
          location: scenario === 'creation' ? null : tus,
          hash: null,
          verified: 0,
        }
      );

      seen.length = 0;
      assert.equal(await apply(), 1);
      assert.deepEqual(
        seen,
        scenario === 'final PATCH'
          ? ['GET ' + download]
          : [
              'GET ' + download,
              'HEAD ' + tus,
              'PATCH ' + tus,
              'GET ' + download,
            ]
      );
      assert.deepEqual(uploaded, content);
      assert.deepEqual(
        { ...(await readFile()) },
        {
          upload_started: 1,
          location: scenario === 'creation' ? null : tus,
          hash,
          verified: 1,
        }
      );
      seen.length = 0;
      assert.equal(await apply(), 0);
      assert.deepEqual(seen, []);
    });
  }
});

test('a refused node keeps the ones the server took before it', async (t) => {
  const env = process.env;
  process.env = { ...env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture-session' };
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-refused-')
  );
  t.after(async () => {
    process.env = env;
    await rm(temporary, { recursive: true, force: true });
  });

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
          mutations: { id: string }[];
        };
        // The third one is refused; the two before it were created.
        return Response.json({
          results: body.mutations.map((mutation, index) => ({
            id: mutation.id,
            status: index === 2 ? 400 : 200,
          })),
        });
      }
      return new Response(null, { status: 204 });
    }
  );

  await withCheckpoint(temporary, async (db) => {
    const insert = db.prepare(
      'INSERT INTO nodes (id,path,parent_id,attrs) VALUES (?,?,?,?)'
    );
    for (const name of ['first', 'second', 'third', 'fourth'])
      insert.run(
        name,
        name + '.html',
        target.parentId,
        JSON.stringify({ type: 'page', name, parentId: target.parentId })
      );

    await assert.rejects(
      withClient(target, true, (client) =>
        applyPlan(db, client, new Map(), 25, () => false)
      ),
      /Could not create third\.html \(status 400\)/
    );

    // The batch is one commit, so the two the server took are recorded and a
    // resume starts at the one it refused, not back at the beginning.
    const sent = db
      .prepare('SELECT id FROM nodes WHERE created=1 ORDER BY rowid')
      .all() as { id: string }[];
    assert.deepEqual(
      sent.map((row) => row.id),
      ['first', 'second']
    );
  });
});

/** Serves a workspace with `count` one-byte attachments waiting to go up. */
const attachmentFixture = (
  t: { mock: { method: typeof import('node:test').mock.method } },
  count: number,
  hold: (id: string) => Promise<void> = async () => {}
) => {
  const workspace = '/client/v1/workspaces/' + target.workspaceId;
  const content = Buffer.from('x');
  const ids = Array.from({ length: count }, (_, index) => 'file' + index);
  const refused = new Set<string>();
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
      const id = /\/files\/([^/]+)/.exec(path)?.[1];
      if (id === undefined) return new Response(null, { status: 204 });
      if (refused.has(id)) return new Response(null, { status: 403 });
      if (method === 'POST') {
        await hold(id);
        return new Response(null, {
          status: 201,
          headers: { location: workspace + '/files/' + id + '/tus/upload' },
        });
      }
      if (method === 'PATCH')
        return new Response(null, {
          status: 204,
          headers: { 'upload-offset': '1' },
        });
      return new Response(content);
    }
  );
  return {
    ids,
    refuse: (id: string) => refused.add(id),
    plant: (db: import('node:sqlite').DatabaseSync) => {
      const insert = db.prepare(
        'INSERT INTO files (id,owner,path,size,location,hash) VALUES (?,?,?,?,NULL,NULL)'
      );
      for (const id of ids) insert.run(id, 'ownerid', id + '.png', 1);
      return new Map(
        ids.map((id) => [
          id + '.png',
          { size: 1, stream: async () => Readable.from([content]) },
        ])
      );
    },
  };
};

const withTemporary = async (t: {
  after: (f: () => Promise<void> | void) => void;
}) => {
  const env = process.env;
  process.env = { ...env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture-session' };
  const temporary = await mkdtemp(
    join(tmpdir(), 'tsuzunowa-notion-bulk-parallel-')
  );
  t.after(async () => {
    process.env = env;
    await rm(temporary, { recursive: true, force: true });
  });
  return temporary;
};

test('attachments go up side by side, up to the number asked for', async (t) => {
  const temporary = await withTemporary(t);
  let inFlight = 0;
  let busiest = 0;
  const waiting: (() => void)[] = [];
  const fixture = attachmentFixture(t, 9, async () => {
    inFlight++;
    busiest = Math.max(busiest, inFlight);
    // Hold every arrival until four of them are waiting together. A run
    // that sends one at a time never gathers four, so each is let go after
    // a moment instead and the test reports busiest as 1 rather than hanging.
    await new Promise<void>((go) => {
      waiting.push(go);
      if (waiting.length >= 4) {
        for (const release of waiting.splice(0)) release();
        return;
      }
      setTimeout(() => {
        const index = waiting.indexOf(go);
        if (index >= 0) waiting.splice(index, 1);
        go();
      }, 50);
    });
    inFlight--;
  });

  await withCheckpoint(temporary, async (db) => {
    const archive = fixture.plant(db);
    const operations = await withClient(target, true, (client) =>
      applyPlan(db, client, archive, 25, () => false, undefined, false, 4)
    );
    assert.equal(operations, 9);
    assert.equal(busiest, 4);
    const left = db
      .prepare('SELECT count(*) pending FROM files WHERE hash IS NULL')
      .get() as { pending: number };
    assert.equal(left.pending, 0);
  });
});

test('one at a time is still available, and still means one', async (t) => {
  const temporary = await withTemporary(t);
  let inFlight = 0;
  let busiest = 0;
  const fixture = attachmentFixture(t, 4, async () => {
    inFlight++;
    busiest = Math.max(busiest, inFlight);
    await new Promise((go) => setImmediate(go));
    inFlight--;
  });

  await withCheckpoint(temporary, async (db) => {
    const archive = fixture.plant(db);
    const operations = await withClient(target, true, (client) =>
      applyPlan(db, client, archive, 25, () => false, undefined, false, 1)
    );
    assert.equal(operations, 4);
    assert.equal(busiest, 1);
  });
});

test('parallel attachments reserve the operation budget and resume the remaining files', async (t) => {
  const temporary = await withTemporary(t);
  let uploads = 0;
  const fixture = attachmentFixture(t, 5, async () => {
    uploads++;
    await new Promise((go) => setImmediate(go));
  });
  await withCheckpoint(temporary, async (db) => {
    const archive = fixture.plant(db);
    const apply = (limit: number) =>
      withClient(target, true, (client) =>
        applyPlan(db, client, archive, 25, () => false, limit, false, 4)
      );
    assert.equal(await apply(1), 1);
    assert.equal(uploads, 1);
    assert.equal(await apply(2), 2);
    assert.equal(uploads, 3);
    assert.equal(await apply(10), 2);
    assert.equal(await apply(10), 0);
    assert.equal(uploads, 5);
  });
});

test('one refused attachment lets the rest finish before it is raised', async (t) => {
  const temporary = await withTemporary(t);
  const fixture = attachmentFixture(t, 4);
  fixture.refuse('file1');

  await withCheckpoint(temporary, async (db) => {
    const archive = fixture.plant(db);
    await assert.rejects(
      withClient(target, true, (client) =>
        applyPlan(db, client, archive, 25, () => false, undefined, false, 4)
      )
    );
    // The three the server took are written down, so a resume asks only for
    // the one it refused instead of sending all four again.
    const left = db
      .prepare('SELECT id FROM files WHERE hash IS NULL')
      .all() as { id: string }[];
    assert.deepEqual(
      left.map((row) => row.id),
      ['file1']
    );
  });
});

/** Answers the calls that come before any work, then defers to `rest`. */
const serveOpening = (
  path: string,
  rest: () => Response | Promise<Response>
) => {
  if (path === '/config') return Response.json({ ...config, pathPrefix: null });
  if (path.endsWith('/workspaces/' + target.workspaceId + '/'))
    return Response.json({
      id: target.workspaceId,
      user: { id: target.userId },
    });
  if (path.endsWith('/page-shares/' + target.parentId))
    return Response.json({ canEdit: true });
  return rest();
};

test('a batch the server could not answer is sent again', async (t) => {
  const temporary = await withTemporary(t);
  let batches = 0;
  let firstPayload: string | undefined;
  t.mock.method(globalThis, 'fetch', async (input: URL, options: RequestInit) =>
    serveOpening(input.pathname, () => {
      if (!input.pathname.endsWith('/mutations/'))
        return new Response(null, { status: 204 });
      batches++;
      // The first answer is the server being unavailable, not a refusal.
      if (batches === 1) {
        firstPayload = String(options.body);
        return new Response(null, { status: 503 });
      }
      assert.equal(String(options.body), firstPayload);
      const body = JSON.parse(String(options.body)) as {
        mutations: { id: string }[];
      };
      return Response.json({
        results: body.mutations.map((mutation) => ({
          id: mutation.id,
          status: 200,
        })),
      });
    })
  );

  await withCheckpoint(temporary, async (db) => {
    const insert = db.prepare(
      'INSERT INTO nodes (id,path,parent_id,attrs) VALUES (?,?,?,?)'
    );
    for (const name of ['first', 'second'])
      insert.run(
        name,
        name + '.html',
        target.parentId,
        JSON.stringify({ type: 'page', name, parentId: target.parentId })
      );

    const done = await withClient(target, true, (client) =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      applyPlan(
        db,
        client,
        new Map(),
        25,
        () => false,
        Infinity,
        false,
        4,
        undefined,
        30_000,
        Date.now,
        [0, 0]
      )
    );

    assert.equal(batches, 2, 'the batch should have been sent twice');
    assert.equal(done, 2);
    const left = db
      .prepare('SELECT count(*) pending FROM nodes WHERE created=0')
      .get() as { pending: number };
    assert.equal(left.pending, 0);
  });
});

for (const status of [400, 429]) {
  test(
    'a batch refused with HTTP ' + status + ' is not sent again',
    async (t) => {
      const temporary = await withTemporary(t);
      let batches = 0;
      t.mock.method(globalThis, 'fetch', async (input: URL) =>
        serveOpening(input.pathname, () => {
          if (!input.pathname.endsWith('/mutations/'))
            return new Response(null, { status: 204 });
          batches++;
          return new Response(null, {
            status,
            headers: { 'retry-after': '3600' },
          });
        })
      );

      await withCheckpoint(temporary, async (db) => {
        db.prepare(
          'INSERT INTO nodes (id,path,parent_id,attrs) VALUES (?,?,?,?)'
        ).run(
          'only',
          'only.html',
          target.parentId,
          JSON.stringify({
            type: 'page',
            name: 'only',
            parentId: target.parentId,
          })
        );

        await assert.rejects(
          withClient(target, true, (client) =>
            applyPlan(
              db,
              client,
              new Map(),
              25,
              () => false,
              Infinity,
              false,
              4,
              undefined,
              30_000,
              Date.now,
              [0, 0]
            )
          ),
          new RegExp('HTTP ' + status)
        );
        // Waiting and asking again would not change the answer.
        assert.equal(batches, 1);
      });
    }
  );
}

test('retries known transport failures without treating arbitrary type errors as transient', async () => {
  assert.equal(transient(new TypeError('Invalid local input')), false);
  assert.equal(transient(new HttpError('Rate limited', 429)), false);
  let attempts = 0;
  const result = await attempt('a test request', [0], async () => {
    if (++attempts === 1)
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('socket closed'), {
          code: 'ECONNRESET',
        }),
      });
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(attempts, 2);
  attempts = 0;
  await assert.rejects(
    attempt(
      'a stopped request',
      [0],
      async () => {
        attempts++;
        throw new HttpError('Unavailable', 503);
      },
      () => true
    ),
    /Unavailable/
  );
  assert.equal(attempts, 1);
  attempts = 0;
  await assert.rejects(
    attempt('an unavailable request', [0, 0], async () => {
      attempts++;
      throw new HttpError('Unavailable', 503);
    }),
    /Unavailable/
  );
  assert.equal(attempts, 3);
});

test('an attachment cut off mid-flight is resumed, not started over', async (t) => {
  const temporary = await withTemporary(t);
  const workspace = '/client/v1/workspaces/' + target.workspaceId;
  const content = Buffer.from('xyz');
  let posts = 0;
  let patches = 0;
  let heads = 0;
  let stored = Buffer.alloc(0);
  let reads = 0;

  t.mock.method(globalThis, 'fetch', async (input: URL, options: RequestInit) =>
    serveOpening(input.pathname, () => {
      const method = options.method ?? 'GET';
      if (method === 'POST') {
        posts++;
        return new Response(null, {
          status: 201,
          headers: { location: workspace + '/files/one/tus/upload' },
        });
      }
      if (method === 'PATCH') {
        patches++;
        assert.equal(
          new Headers(options.headers).get('upload-offset'),
          String(stored.length)
        );
        assert(options.body instanceof Uint8Array);
        assert.deepEqual(
          Buffer.from(options.body),
          content.subarray(stored.length)
        );
        if (patches === 1) {
          stored = content.subarray(0, 1);
          return new Response(null, { status: 502 });
        }
        stored = Buffer.concat([stored, options.body]);
        return new Response(null, {
          status: 204,
          headers: { 'upload-offset': String(stored.length) },
        });
      }
      if (method === 'HEAD') {
        heads++;
        return new Response(null, {
          status: 200,
          headers: {
            'upload-offset': String(stored.length),
            'tus-resumable': '1.0.0',
          },
        });
      }
      reads++;
      if (stored.length !== content.length)
        return new Response(null, { status: 404 });
      if (reads === 2) return new Response(null, { status: 503 });
      return new Response(stored);
    })
  );

  await withCheckpoint(temporary, async (db) => {
    db.prepare(
      'INSERT INTO files (id,owner,path,size,location,hash) VALUES (?,?,?,?,NULL,NULL)'
    ).run('one', 'ownerid', 'one.png', content.length);
    const archive = new Map([
      [
        'one.png',
        { size: content.length, stream: async () => Readable.from([content]) },
      ],
    ]);

    await withClient(target, true, (client) =>
      applyPlan(
        db,
        client,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        archive as any,
        25,
        () => false,
        Infinity,
        false,
        4,
        undefined,
        30_000,
        Date.now,
        [0, 0]
      )
    );

    // One creation, not two: the second try read the row again, found where
    // the server had put the upload, and asked it how far it had got.
    assert.equal(posts, 1);
    assert.equal(heads, 1);
    assert.equal(patches, 2);
    const row = db.prepare('SELECT hash FROM files WHERE id=?').get('one') as {
      hash: string | null;
    };
    assert.equal(row.hash, createHash('sha256').update(content).digest('hex'));
    assert.deepEqual(stored, content);
    assert.equal(reads, 3);
  });
});

test('the attachments a workspace is too small to hold are found before any are sent', async (t) => {
  const temporary = await withTemporary(t);
  await withCheckpoint(temporary, async (db) => {
    const insert = db.prepare(
      'INSERT INTO files (id,owner,path,size,location,hash) VALUES (?,?,?,?,NULL,NULL)'
    );
    insert.run('small', 'ownerid', 'small.png', 1_000);
    insert.run('exact', 'ownerid', 'exact.png', 500 * 1024 * 1024);
    insert.run('over', 'ownerid', 'over.psd', 900 * 1024 * 1024);
    insert.run('huge', 'ownerid', 'huge.7z', 4_254_719_055);
    insert.run('complete', 'ownerid', 'finished.7z', 5_000_000_000);
    db.prepare('UPDATE files SET hash=? WHERE id=?').run(
      'already-uploaded',
      'complete'
    );

    // A workspace that caps one file at 500 MiB.
    const refused = oversizedAttachments(db, BigInt(500 * 1024 * 1024));
    assert.deepEqual(
      refused.map((row) => row.path),
      ['huge.7z', 'over.psd'],
      'largest first, and the one exactly at the cap is allowed'
    );

    // A workspace that caps nothing refuses nothing, however large the file.
    assert.deepEqual(oversizedAttachments(db, undefined), []);
    assert.equal(oversizedAttachments(db, 0n).length, 4);
  });
});

test('a refusal carries the reason the server gave', async (t) => {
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
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    if (input.pathname === '/config')
      return Response.json({ ...config, pathPrefix: null });
    return Response.json(
      {
        code: 'email_or_password_incorrect',
        message: 'Invalid email or password.',
      },
      { status: 400 }
    );
  });
  // A wrong password and an account nobody has let in yet both come back as
  // 400. Without the server's own words, the two are impossible to tell
  // apart from here.
  await assert.rejects(
    withClient(target, true, async () => {}),
    (error: Error) =>
      error.message.includes('email_or_password_incorrect') &&
      error.message.includes('Invalid email or password.')
  );
});
