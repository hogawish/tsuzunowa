import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Zip from 'adm-zip';

import { clearPlan, meta, withCheckpoint } from './checkpoint';

test(
  'inline harvest completes its plan and resumes safely after either interrupted pass',
  { timeout: 120000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'inline-harvest-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'export.zip');
    const output = join(root, 'run');
    const config = join(root, 'run.json');
    const zip = new Zip();
    const pageId = 'a'.repeat(32);
    zip.addFile(
      'Page ' + pageId + '.html',
      Buffer.from('<div class="page-body"><p>Example body</p></div>')
    );
    const original = zip.toBuffer();
    await writeFile(source, original);
    const target = {
      apiUrl: 'http://127.0.0.1:1',
      workspaceId: 'ws',
      userId: 'user',
      parentId: 'parent',
    };
    await writeFile(config, JSON.stringify({ zip: source, output, target }));

    // No real API calls or server writes; the normal destination read
    // checks still run before the CLI rejects the incomplete plan.
    const mock = `globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const json = (body, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json' }
    });
    if (url.hostname === 'api.notion.com') {
      if (process.env.HARVEST_FIXTURE_FAIL === '1') return json({}, 401);
      return json({ object: 'page', parent: { type: 'workspace', workspace: true } });
    }
    if (url.pathname === '/config') return json({name:'Test',avatar:'',version:'test',sha:'test',pathPrefix:null});
    if (url.pathname.endsWith('/workspaces/ws/')) return json({id:'ws',user:{id:'user'}});
    if (url.pathname.endsWith('/page-shares/parent')) return json({canEdit:true});
    throw new Error('Unexpected network request: ' + url.pathname);
  };`;
    const preload = 'data:text/javascript,' + encodeURIComponent(mock);
    const cli = async (
      file: string,
      action: string,
      flags: string[] = [],
      fail = false
    ) => {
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
        {
          env: {
            ...process.env,
            NOTION_TOKEN: 'fixture',
            TSUZUNOWA_MIGRATION_TOKEN: 'fixture',
            HARVEST_FIXTURE_FAIL: fail ? '1' : '0',
          },
        }
      );
      return JSON.parse(stdout);
    };

    const plainConfig = join(root, 'plain.json');
    await writeFile(
      plainConfig,
      JSON.stringify({ zip: source, output: join(root, 'plain'), target })
    );
    assert.equal((await cli(plainConfig, 'plan', [], true)).phase, 'planned');

    await assert.rejects(
      cli(config, 'plan', ['--harvest'], true),
      /Notion returned 401/
    );
    let status = await cli(config, 'status');
    assert.equal(status.pendingHarvestPlan, true);
    assert.equal(status.complete, false);
    assert.ok(status.nodes > 0);
    await assert.rejects(
      cli(config, 'apply'),
      /Plan with harvest is incomplete/
    );
    await assert.rejects(
      cli(config, 'verify'),
      /Plan with harvest is incomplete/
    );
    await assert.rejects(cli(config, 'plan'), /Resume plan --harvest/);

    const completed = await cli(config, 'plan', ['--harvest']);
    assert.equal(completed.phase, 'planned');
    assert.ok(completed.rootId);
    assert.equal(
      JSON.parse(await readFile(join(output, 'notion-parents.json'), 'utf8'))
        .parents[pageId].parent,
      null
    );
    assert.equal(
      (await cli(config, 'plan', ['--harvest'])).rootId,
      completed.rootId
    );
    assert.equal((await cli(config, 'status')).pendingHarvestPlan, undefined);

    const secondOutput = join(root, 'interrupt-replacement');
    const secondConfig = join(root, 'replacement.json');
    await writeFile(
      secondConfig,
      JSON.stringify({ zip: source, output: secondOutput, target })
    );
    await assert.rejects(
      cli(secondConfig, 'plan', ['--harvest'], true),
      /Notion returned 401/
    );
    // Simulate a killed process after clearing the first pass, before the
    // replacement transaction commits. The durable hold must survive.
    await withCheckpoint(secondOutput, async (db) => {
      clearPlan(db);
      assert.equal(meta(db, 'summary'), undefined);
      assert.equal(meta(db, 'pendingHarvestPlan'), true);
    });
    status = await cli(secondConfig, 'status');
    assert.equal(status.pendingHarvestPlan, true);
    assert.equal(status.nodes, 0);
    assert.equal(status.complete, false);
    await assert.rejects(
      cli(secondConfig, 'apply'),
      /Plan with harvest is incomplete/
    );
    await assert.rejects(
      cli(secondConfig, 'verify'),
      /Plan with harvest is incomplete/
    );

    const changedTarget = join(root, 'different-target.json');
    await writeFile(
      changedTarget,
      JSON.stringify({
        zip: source,
        output: secondOutput,
        target: { ...target, parentId: 'other' },
      })
    );
    await assert.rejects(
      cli(changedTarget, 'plan', ['--harvest']),
      /Destination changed\. Finish this run where it started/
    );
    zip.addZipComment('different export');
    await writeFile(source, zip.toBuffer());
    await assert.rejects(
      cli(secondConfig, 'plan', ['--harvest']),
      /The ZIP changed since planning/
    );
    await writeFile(source, original);
    const recovered = await cli(secondConfig, 'plan', ['--harvest']);
    assert.equal(recovered.phase, 'planned');
    status = await cli(secondConfig, 'status');
    assert.equal(status.pendingHarvestPlan, undefined);
    assert.ok(status.nodes > 0);
    assert.equal(status.rootId, recovered.rootId);
  }
);
