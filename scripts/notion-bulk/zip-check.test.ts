import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Zip from 'adm-zip';

import { fingerprintZip, withArchive } from './archive';
import { meta, putMeta, requireCheckedZip, withCheckpoint } from './checkpoint';
import { withZipCheck } from './zip-check';

test('a cache-only read refuses damaged parts without replacing them', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cached-parts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'outer.zip');
  const part = new Zip();
  part.addFile('a.html', Buffer.from('a'));
  const outer = new Zip();
  outer.addFile('a.zip', part.toBuffer());
  await writeFile(path, outer.toBuffer());
  const { sha256, identity } = await fingerprintZip(path);
  const source = { path, identity, expectedSha256: sha256 };
  const limits = { maxEntries: 10, maxExpandedBytes: 100000 };
  const run = async () => assert.fail('must not reach the writer');
  await assert.rejects(
    withArchive(source, root, limits, run),
    /invalid cached/
  );
  await withArchive(path, root, limits, async () => {});
  const directory = join(root, 'zip-parts', sha256);
  const cached = join(directory, (await readdir(directory))[0]!);
  const corrupted = await readFile(cached);
  corrupted[0] = 0;
  await writeFile(cached, corrupted);
  await assert.rejects(
    withArchive(source, root, limits, run),
    /invalid cached/
  );
  assert.deepEqual(await readFile(cached), corrupted);
});

test('a pending check survives a crash and a premature transfer error still waits for SHA', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pending-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'file.zip');
  await writeFile(path, 'fixture');
  const { identity, sha256 } = await fingerprintZip(path);
  await withCheckpoint(root, async (db) => {
    await assert.rejects(
      withZipCheck(db, { path, identity, expectedSha256: sha256 }, async () => {
        assert.equal(meta(db, 'pendingZipCheck'), 'checking');
        throw new Error('transfer failed');
      }),
      /transfer failed/
    );
    requireCheckedZip(db);
    putMeta(db, 'pendingZipCheck', 'checking');
  });
  await withCheckpoint(root, async (db) =>
    assert.throws(() => requireCheckedZip(db), /confirm-zip-recovery/)
  );
});

test(
  'apply overlaps the wrapper check, quarantines a mismatch and resumes only after explicit strict recovery',
  { timeout: 90000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'overlap-cli-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const zip = join(root, 'outer.zip');
    const inner = new Zip();
    inner.addFile(
      'Page.html',
      Buffer.from(
        '<html><head><title>Page</title></head><body><p>Content</p></body></html>'
      )
    );
    const outer = new Zip();
    outer.addFile('Part.zip', inner.toBuffer());
    const original = outer.toBuffer();
    await writeFile(zip, original);
    const sent: string[] = [];
    let requests = 0;
    const server = createServer(async (req, res) => {
      requests++;
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/config')
        return res.end(
          JSON.stringify({
            name: 'Test',
            avatar: '',
            version: 'test',
            sha: 'test',
            pathPrefix: null,
          })
        );
      if (req.url?.endsWith('/workspaces/ws/'))
        return res.end(JSON.stringify({ id: 'ws', user: { id: 'user' } }));
      if (req.url?.endsWith('/page-shares/parent'))
        return res.end('{"canEdit":true}');
      if (req.url?.endsWith('/mutations/')) {
        let body = '';
        for await (const piece of req) body += piece;
        const mutations = JSON.parse(body).mutations as {
          id: string;
          type: string;
        }[];
        sent.push(...mutations.map((m) => m.type));
        return res.end(
          JSON.stringify({
            results: mutations.map(({ id }) => ({ id, status: 201 })),
          })
        );
      }
      res.writeHead(400).end();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    t.after(() => {
      server.close();
    });
    const address = server.address();
    assert(address && typeof address !== 'string');
    const output = join(root, 'out');
    const config = join(root, 'config.json');
    const target = {
      apiUrl: 'http://127.0.0.1:' + address.port,
      workspaceId: 'ws',
      userId: 'user',
      parentId: 'parent',
    };
    const writeConfig = (approval?: unknown) =>
      writeFile(
        config,
        JSON.stringify({
          zip,
          output,
          target,
          ...(approval === undefined ? {} : { overlapZipHash: approval }),
        })
      );
    const approved = {
      isolatedTarget: target,
      confirmIsolated: true,
      acceptPartialNodes: true,
    };
    await writeConfig();
    const cli = async (action: string, ...flags: string[]) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(new URL('./cli.ts', import.meta.url)),
          action,
          config,
          ...flags,
        ],
        { env: { ...process.env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture' } }
      );
      return JSON.parse(stdout);
    };
    await cli('plan');
    // Even an otherwise valid flag cannot send a request without a matching
    // isolation approval. Normal plan/apply does not require the option.
    await assert.rejects(
      cli('apply', '--overlap-zip-hash'),
      /requires explicit overlapZipHash approval/
    );
    await writeConfig({
      ...approved,
      isolatedTarget: { ...target, workspaceId: 'other' },
    });
    await assert.rejects(
      cli('apply', '--overlap-zip-hash'),
      /approved isolated target does not match/
    );
    await writeConfig({ ...approved, confirmIsolated: false });
    await assert.rejects(cli('apply', '--overlap-zip-hash'), /confirmIsolated/);
    await writeConfig({ ...approved, acceptPartialNodes: false });
    await assert.rejects(
      cli('apply', '--overlap-zip-hash'),
      /acceptPartialNodes/
    );
    assert.equal(requests, 0);
    assert.equal(sent.length, 0);
    assert.equal((await cli('status')).pendingZipCheck, undefined);
    await writeConfig(approved);
    const paused = await cli(
      'apply',
      '--overlap-zip-hash',
      '--max-operations=1'
    );
    assert.equal(paused.phase, 'paused');
    assert.equal(paused.created, 1);
    assert.equal((await cli('status')).pendingZipCheck, undefined);
    // Changing only the envelope keeps the cached entry CRC valid.
    outer.addZipComment('different envelope');
    await writeFile(zip, outer.toBuffer());
    await assert.rejects(cli('apply'), /ZIP changed since planning/);
    assert.deepEqual(sent, ['node.create']);
    await assert.rejects(
      cli('apply', '--overlap-zip-hash'),
      /ZIP check failed/
    );
    const state = await cli('status');
    assert.equal(state.created, state.nodes);
    assert.equal(state.saved, 0);
    assert.deepEqual(sent, ['node.create', 'node.create']);
    assert.equal(state.pendingZipCheck, 'failed');
    assert.equal(state.complete, false);
    assert.equal(state.created, sent.length);
    await assert.rejects(cli('verify'), /confirm-zip-recovery/);
    await assert.rejects(
      cli('apply', '--confirm-zip-recovery'),
      /ZIP changed since planning/
    );
    await writeFile(zip, original);
    await assert.rejects(
      cli('apply', '--overlap-zip-hash'),
      /confirm-zip-recovery/
    );
    assert.equal(sent.length, state.created);
    const done = await cli('apply', '--confirm-zip-recovery');
    assert.equal(done.phase, 'applied');
    assert.equal(done.created, done.nodes);
    assert.equal(
      sent.filter((type) => type === 'node.create').length,
      done.nodes
    );
    assert.ok(sent.includes('document.update'));
  }
);
