import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  copyFile,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Zip from 'adm-zip';

import {
  attributes,
  meta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';

const parentId = '1'.repeat(32),
  childId = '2'.repeat(32);
const page = (body: string) =>
  '<div class="page-body"><p>' + body + '</p></div>';

const writeZip = (path: string, files: Record<string, string>) => {
  const zip = new Zip();
  for (const [name, body] of Object.entries(files))
    zip.addFile(name, Buffer.from(body));
  // Of one time, so that no version counts as the later one.
  for (const entry of zip.getEntries())
    entry.header.time = new Date(2026, 0, 1);
  zip.writeZip(path);
};

/** A directory of its own, and a CLI whose requests are answered and logged. */
async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'multi-zip-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const log = join(root, 'requests.jsonl');
  const target = {
    apiUrl: 'http://127.0.0.1:1',
    workspaceId: 'ws',
    userId: 'user',
    parentId: 'parent',
  };
  const mock = `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input));
  appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({host:url.hostname,path:url.pathname,method:options.method ?? 'GET'})+'\\n');
  const json = (value, status=200) => Response.json(value,{status});
  if (url.hostname === 'api.notion.com') {
    if (process.env.FIXTURE_REVOKED === '1') return json({},401);
    if (url.pathname.replaceAll('-','').endsWith('${childId}')) return json({object:'page',parent:{type:'page_id',page_id:'${parentId}'}});
    if (url.pathname.replaceAll('-','').endsWith('${parentId}')) return json({object:'page',parent:{type:'workspace',workspace:true}});
    throw new Error('Unapproved synthetic source: '+url.pathname);
  }
  if (url.hostname !== '127.0.0.1') throw new Error('Unexpected host');
  if (url.pathname === '/config') return json({name:'Test',avatar:'',version:'test',sha:'test',pathPrefix:null});
  if (url.pathname.endsWith('/workspaces/ws/')) return json({id:'ws',user:{id:'user'}});
  if (url.pathname.endsWith('/page-shares/parent')) return json({canEdit:true});
  if (url.pathname.endsWith('/mutations/')) return json({results:JSON.parse(String(options.body)).mutations.map(({id})=>({id,status:200}))});
  throw new Error('Unexpected destination operation: '+url.pathname);
};`;
  const preload = 'data:text/javascript,' + encodeURIComponent(mock);
  const cli = async (
    action: string,
    config: string,
    flags: string[] = [],
    revoked = false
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
        config,
        ...flags,
      ],
      {
        env: {
          ...process.env,
          FIXTURE_LOG: log,
          FIXTURE_REVOKED: revoked ? '1' : '0',
          NOTION_TOKEN: 'synthetic',
          TSUZUNOWA_MIGRATION_TOKEN: 'synthetic',
        },
      }
    );
    return JSON.parse(stdout);
  };
  return { root, log, target, cli };
}

test(
  'multi-ZIP CLI persists every source, resumes harvest, rejects conflicts and changed input before writes',
  { timeout: 120000 },
  async (t) => {
    const { root, log, target, cli } = await fixture(t);
    const paths = [join(root, 'parent.zip'), join(root, 'child.zip')];
    writeZip(paths[0]!, {
      ['Parent ' + parentId + '.html']: page('Parent sentinel'),
      'Notes.html': page('Unidentified A'),
      'Tasks.csv': 'Name\nSeparate A',
    });
    writeZip(paths[1]!, {
      ['Child ' + childId + '.html']: page('Child sentinel'),
      ['Parent ' + parentId + '.html']: page('Parent sentinel'),
      'Notes.html': page('Unidentified B'),
      'Tasks.csv': 'Name\nSeparate B',
    });
    const output = join(root, 'run'),
      config = join(root, 'run.json');
    const configure = (zips = paths, destination = output, file = config) =>
      writeFile(file, JSON.stringify({ zips, output: destination, target }));
    await configure();
    await assert.rejects(
      cli('plan', config, ['--harvest'], true),
      /Notion returned 401/
    );
    assert.equal((await cli('status', config)).pendingHarvestPlan, true);
    await assert.rejects(
      cli('apply', config),
      /Plan with harvest is incomplete/
    );
    const plan = await cli('plan', config, ['--harvest']);
    assert.equal(plan.sourceAliases, 1);
    assert.equal(plan.databases, 2);
    const physicalPaths = await Promise.all(
      paths.map((path) => realpath(path))
    );
    await withCheckpoint(output, async (db) => {
      const sources = meta<{
        archives: { path: string; sha256: string; size: number }[];
      }>(db, 'binding')!.archives;
      assert.equal(sources.length, 2);
      assert.deepEqual(
        sources.map(({ path }) => path).sort(),
        physicalPaths.sort()
      );
      for (const source of sources) {
        assert.match(source.sha256, /^[a-f0-9]{64}$/);
        assert(source.size > 0);
      }
      const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
      const p = nodes.filter(
        (node) => attributes(node).metadata?.['notion.id'] === parentId
      );
      const c = nodes.filter(
        (node) => attributes(node).metadata?.['notion.id'] === childId
      );
      assert.equal(p.length, 1);
      assert.equal(c.length, 1);
      assert.equal(c[0]!.parent_id, p[0]!.id);
      assert.equal(
        nodes.filter((node) => node.path.endsWith('/Notes.html')).length,
        2
      );
      assert.equal(
        db.prepare('SELECT count(*) n FROM zip_source_entries').get()!.n,
        7
      );
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 5);
    });
    const report = JSON.parse(
      await readFile(join(output, 'migration-report.plan.json'), 'utf8')
    );
    assert.equal(report.source.archives.length, 2);
    await configure([...paths].reverse());
    assert.equal((await cli('plan', config)).rootId, plan.rootId);
    const parents = JSON.parse(
      await readFile(join(output, 'notion-parents.json'), 'utf8')
    ).parents;
    assert.equal(parents[childId].parent, parentId);

    const applied = await cli('apply', config);
    assert.equal(applied.phase, 'applied');
    assert(applied.operations > 0);
    assert.equal((await cli('apply', config)).operations, 0);
    const requestsBeforeNegative = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const writesBeforeNegative = requestsBeforeNegative.filter(
      ({ method }) => method !== 'GET'
    ).length;
    assert(writesBeforeNegative > 0);

    // Keep the same distinct content set, but replace one physical alias.
    // Aggregate set identity alone cannot detect this source-manifest change.
    const alias = join(root, 'parent-copy.zip'),
      aliasConfig = join(root, 'aliases.json');
    await copyFile(paths[0]!, alias);
    await configure([...paths, alias], join(root, 'aliases'), aliasConfig);
    const aliasPlan = await cli('plan', aliasConfig);
    await copyFile(paths[1]!, alias);
    await assert.rejects(
      cli('apply', aliasConfig),
      /A source ZIP changed since planning/
    );
    assert.equal(aliasPlan.archives.length, 3);

    writeZip(paths[1]!, {
      ['Child ' + childId + '.html']: page('Changed sentinel'),
    });
    await assert.rejects(cli('apply', config), /ZIP changed since planning/);
    const conflictConfig = join(root, 'conflict.json'),
      conflictOutput = join(root, 'conflict');
    writeZip(paths[1]!, {
      ['Parent ' + parentId + '.html']: page('Conflicting version'),
    });
    await configure(paths, conflictOutput, conflictConfig);
    const conflict = await cli('plan', conflictConfig);
    assert.equal(conflict.sourceConflicts.length, 1);
    assert.equal(conflict.sourceConflicts[0].id, parentId);
    await assert.rejects(
      cli('apply', conflictConfig),
      /Source ZIP variants conflict/
    );
    await assert.rejects(
      cli('verify', conflictConfig),
      /Source ZIP variants conflict/
    );
    const blocked = JSON.parse(
      await readFile(join(conflictOutput, 'migration-report.plan.json'), 'utf8')
    );
    assert.equal(blocked.status, 'blocked');
    assert(
      blocked.differences.some(
        (item: { code: string }) => item.code === 'source-content-conflict'
      )
    );
    const requests = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(
      requests.filter(({ method }) => method !== 'GET').length,
      writesBeforeNegative,
      'negative apply never sends destination mutations'
    );
  }
);

test('preferZips settles differing copies and cannot change after the plan', async (t) => {
  const { root, log, target, cli } = await fixture(t);
  const paths = [join(root, 'old.zip'), join(root, 'new.zip')];
  for (const [index, path] of paths.entries())
    writeZip(path, {
      ['Parent ' + parentId + '.html']: page('Version ' + index),
    });
  const configure = async (name: string, preferZips: string[]) => {
    const file = join(root, name + '.json');
    await writeFile(
      file,
      JSON.stringify({
        zips: paths,
        preferZips,
        output: join(root, name),
        target,
      })
    );
    return file;
  };
  const unlisted = await configure('unlisted', [join(root, 'other.zip')]);
  const config = await configure('chosen', [paths[1]!]);
  const [chosen] = await Promise.all([
    cli('plan', config),
    assert.rejects(
      cli('plan', unlisted),
      /preferZips may only name files listed in zips/
    ),
  ]);
  assert.deepEqual(chosen.sourceConflicts, []);
  assert.equal(chosen.sourceVersions.length, 1);
  await configure('chosen', [paths[0]!]);
  await assert.rejects(cli('apply', config), /ZIP selection changed/);
  const requests = await readFile(log, 'utf8').catch(() => '');
  assert.doesNotMatch(requests, /"method":"(?!GET)/);
});
