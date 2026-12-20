import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Zip from 'adm-zip';

import { meta, putMeta, withCheckpoint } from './checkpoint';

test(
  'a named cache carries the ZIP checks between output directories',
  { timeout: 120000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'zip-cache-cli-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'export.zip');
    const cache = join(root, 'zip-cache');
    const inner = new Zip();
    inner.addFile(
      'Page ' + 'a'.repeat(32) + '.html',
      Buffer.from('<div class="page-body"><p>Example body</p></div>')
    );
    const outer = new Zip();
    outer.addFile('Export-part-1.zip', inner.toBuffer());
    await writeFile(source, outer.toBuffer());
    const target = {
      apiUrl: 'http://127.0.0.1:1',
      workspaceId: 'ws',
      userId: 'user',
      parentId: 'parent',
    };

    // Every plan gets an output directory of its own, and none of them
    // exists before the run that makes it. This is what used to fail:
    // the checks were written into a directory nothing had created yet.
    let plans = 0;
    const planConfig = async (zipCache?: string) => {
      const output = join(root, 'plans', 'plan-' + ++plans);
      const path = join(root, 'plan-' + plans + '.json');
      await writeFile(
        path,
        JSON.stringify({
          zip: source,
          output,
          target,
          ...(zipCache && { zipCache }),
        })
      );
      return { path, output };
    };

    const mock = `globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json' }
    });
    if (url.pathname === '/config') return json({name:'Test',avatar:'',version:'test',sha:'test',pathPrefix:null});
    if (url.pathname.endsWith('/workspaces/ws/')) return json({id:'ws',user:{id:'user'}});
    if (url.pathname.endsWith('/page-shares/parent')) return json({canEdit:true});
    throw new Error('Unexpected network request: ' + url.pathname);
  };`;
    const preload = 'data:text/javascript,' + encodeURIComponent(mock);
    const cli = async (file: string, action: string, flags: string[] = []) => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [
          '--import',
          preload,
          '--import',
          'tsx',
          fileURLToPath(new URL('./cli.ts', import.meta.url)),
          action,
          file,
          ...flags,
        ],
        { env: { ...process.env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture' } }
      );
      return JSON.parse(stdout) as Record<string, never>;
    };

    const reuse = ['--reuse-zip-checks'];
    const first = await planConfig(cache);
    const started = await cli(first.path, 'plan', reuse);
    // Asking makes the plan a preview even when there was nothing to take.
    assert.equal(started.phase, 'preview');
    assert.deepEqual(started.reusedChecks, {
      format: 1,
      sourceHash: 0,
      parts: 0,
    });
    assert.ok(await stat(join(cache, 'zip-checks.json')));
    await assert.rejects(stat(join(first.output, 'zip-parts')));

    const second = await planConfig(cache);
    const reused = await cli(second.path, 'plan', reuse);
    assert.equal(reused.phase, 'preview');
    // The default takes the part checks and still hashes the source, so
    // every plan proves the export itself has not changed.
    assert.deepEqual(reused.reusedChecks, {
      format: 1,
      sourceHash: 0,
      parts: 1,
    });
    const report = JSON.parse(
      await readFile(join(second.output, 'migration-report.plan.json'), 'utf8')
    ) as { integrity: unknown };
    assert.deepEqual(report.integrity, {
      verified: false,
      skipped: { format: 1, sourceHash: 0, parts: 1 },
    });

    // Reading the plan is allowed; writing from it is not.
    const status = await cli(second.path, 'status');
    assert.equal(status.phase, 'preview');
    assert.deepEqual(status.reusedChecks, reused.reusedChecks);
    await assert.rejects(cli(second.path, 'apply'), /preview-only/);
    // The mark lives in the checkpoint, so losing the JSON cache does not
    // turn an unverified plan back into an appliable one.
    await rm(join(cache, 'zip-checks.json'));
    await assert.rejects(cli(second.path, 'apply'), /preview-only/);
    assert.deepEqual(
      (await cli(second.path, 'status')).reusedChecks,
      reused.reusedChecks
    );

    // A released alpha.4 preview has only the old hold with no counts.
    await withCheckpoint(second.output, async (db) => {
      db.exec("DELETE FROM meta WHERE name='unverifiedChecks'");
    });
    const legacy = await cli(second.path, 'status');
    assert.equal(legacy.phase, 'preview');
    assert.deepEqual(legacy.reusedChecks, {
      format: 1,
      sourceHash: null,
      parts: null,
    });
    const legacyPlan = await cli(second.path, 'plan', reuse);
    assert.equal(legacyPlan.phase, 'preview');
    const legacyReport = JSON.parse(
      await readFile(join(second.output, 'migration-report.plan.json'), 'utf8')
    );
    assert.deepEqual(legacyReport.integrity, {
      verified: false,
      skipped: { format: 1, sourceHash: null, parts: null },
    });
    await assert.rejects(cli(second.path, 'apply'), /preview-only/);

    // A lone current hold (for example a partially upgraded checkpoint) is
    // equally effective in status, report and apply.
    await withCheckpoint(second.output, async (db) => {
      db.exec("DELETE FROM meta WHERE name='unverifiedZipPlan'");
      putMeta(db, 'unverifiedChecks', { format: 1, sourceHash: 0, parts: 1 });
    });
    assert.equal((await cli(second.path, 'status')).phase, 'preview');
    await assert.rejects(cli(second.path, 'apply'), /preview-only/);
    assert.equal((await cli(second.path, 'plan')).phase, 'planned');
    await withCheckpoint(second.output, async (db) => {
      assert.equal(meta(db, 'unverifiedZipPlan'), undefined);
      assert.equal(meta(db, 'unverifiedChecks'), undefined);
    });

    // A plan that makes its own checks is appliable and says so.
    const third = await planConfig(cache);
    const strict = await cli(third.path, 'plan');
    assert.equal(strict.phase, 'planned');
    assert.equal(strict.reusedChecks, undefined);
    const strictReport = JSON.parse(
      await readFile(join(third.output, 'migration-report.plan.json'), 'utf8')
    ) as { integrity: unknown };
    assert.deepEqual(strictReport.integrity, { verified: true });

    // Without a named cache the checks stay in the run's own directory, so
    // a plan in a new output directory has nothing to take.
    const alone = await planConfig();
    const lonely = await cli(alone.path, 'plan', reuse);
    assert.deepEqual(lonely.reusedChecks, {
      format: 1,
      sourceHash: 0,
      parts: 0,
    });
    assert.ok(await stat(join(alone.output, 'zip-checks.json')));
    await assert.rejects(
      cli(third.path, 'apply', reuse),
      /Usage: npm run notion:bulk/
    );
  }
);
