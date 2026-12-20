import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Zip from 'adm-zip';

test(
  'a plan may reuse the shared ZIP checks, and nothing may be written from it',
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
    // exists before the run that makes it.
    let plans = 0;
    const planConfig = async (withCache = true) => {
      const output = join(root, 'plans', 'plan-' + ++plans);
      const path = join(root, 'plan-' + plans + '.json');
      await writeFile(
        path,
        JSON.stringify({
          zip: source,
          output,
          target,
          ...(withCache && { zipCache: cache }),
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
      return JSON.parse(stdout) as Record<string, unknown>;
    };

    const reuse = ['--reuse-zip-checks'];
    const first = await planConfig();
    // The first run has nothing to reuse: it makes every check, writes the
    // parts into the named cache, and stays appliable. This is the run that
    // used to fail, because the output directory did not exist yet.
    const planned = await cli(first.path, 'plan', reuse);
    assert.equal(planned.phase, 'planned');
    assert.equal(planned.unverifiedChecks, null);
    assert.ok(await stat(join(cache, 'zip-checks.json')));
    await assert.rejects(stat(join(first.output, 'zip-parts')));

    const second = await planConfig();
    const reused = await cli(second.path, 'plan', reuse);
    assert.equal(reused.phase, 'planned');
    assert.deepEqual(reused.unverifiedChecks, {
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
    assert.deepEqual(status.unverifiedChecks, reused.unverifiedChecks);
    const refused = /reused recorded ZIP checks/;
    await assert.rejects(cli(second.path, 'apply'), refused);
    // The mark lives in the checkpoint, so losing the JSON cache does not
    // turn an unverified plan back into an appliable one.
    await rm(join(cache, 'zip-checks.json'));
    await assert.rejects(cli(second.path, 'apply'), refused);
    assert.deepEqual(
      (await cli(second.path, 'status')).unverifiedChecks,
      reused.unverifiedChecks
    );

    // A plan that makes its own checks is appliable, cache or no cache.
    const third = await planConfig();
    assert.equal((await cli(third.path, 'plan')).unverifiedChecks, null);
    const fourth = await planConfig(false);
    assert.equal((await cli(fourth.path, 'plan')).unverifiedChecks, null);
    await assert.rejects(
      cli(fourth.path, 'plan', reuse),
      /--reuse-zip-checks needs zipCache/
    );
    await assert.rejects(
      cli(third.path, 'apply', reuse),
      /Usage: npm run notion:bulk/
    );
  }
);
