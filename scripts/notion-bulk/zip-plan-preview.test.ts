import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { YDoc } from '@colanode/crdt';
import Zip from 'adm-zip';

import {
  bodyMutations,
  clearPlan,
  meta,
  requireCompletedPlan,
  withCheckpoint,
} from './checkpoint';

test(
  'reused ZIP checks can only produce a preview until a strict replan succeeds',
  { timeout: 120000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'tsuzunowa-zip-preview-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'export.zip');
    const output = join(root, 'run');
    const config = join(root, 'run.json');
    const inner = (text: string) => {
      const zip = new Zip();
      zip.addFile('Page.html', Buffer.from('<p>' + text + '</p>'));
      return zip.toBuffer();
    };
    const outer = new Zip();
    outer.addFile('Export-part-1.zip', inner('AAA'));
    const original = outer.toBuffer();
    await writeFile(source, original);
    await writeFile(
      config,
      JSON.stringify({
        zip: source,
        output,
        target: {
          apiUrl: 'http://127.0.0.1:1',
          workspaceId: 'ws',
          userId: 'user',
          parentId: 'parent',
        },
      })
    );
    const noNetwork =
      'data:text/javascript,' +
      encodeURIComponent(
        'globalThis.fetch = () => { throw new Error("Unexpected network access"); };'
      );
    const cli = async (action: string, ...flags: string[]) =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            [
              '--import',
              noNetwork,
              '--import',
              'tsx',
              fileURLToPath(new URL('./cli.ts', import.meta.url)),
              action,
              config,
              ...flags,
            ],
            { env: { ...process.env, TSUZUNOWA_MIGRATION_TOKEN: 'fixture' } }
          )
        ).stdout
      );
    const contents = () =>
      withCheckpoint(output, async (db) => {
        const page = db
          .prepare('SELECT id FROM nodes WHERE path=?')
          .get('Page.html') as { id: string };
        return JSON.stringify(
          new YDoc(
            [...bodyMutations(db, page.id)].map(({ data }) => data.data)
          ).getObject()
        );
      });

    // =all gives up the source hash as well; the plain flag keeps it.
    const first = await cli('plan', '--reuse-zip-checks=all');
    assert.equal(first.phase, 'preview');
    assert.equal(first.requiresStrictPlan, true);
    assert.equal(first.stages.outcome, 'new-plan');
    assert.equal(first.stages.hash.taken, true);
    assert.match(await contents(), /AAA/);

    const receiptPath = join(output, 'zip-checks.json');
    const receipt = JSON.parse(await readFile(receiptPath, 'utf8'));
    const cache = join(output, 'zip-parts', first.zipSha256);
    const [name] = await readdir(cache);
    const part = join(cache, name!);
    const replacement = inner('BBB');
    assert.equal(replacement.length, (await stat(part)).size);
    await writeFile(part, replacement);
    const { size, mtimeMs, ctimeMs, birthtimeMs, ino, dev } = await stat(part);
    const key = first.zipSha256 + '/' + name!;
    Object.assign(receipt.parts[key], {
      size,
      mtimeMs,
      ctimeMs,
      birthtimeMs,
      ino,
      dev,
    });
    await writeFile(receiptPath, JSON.stringify(receipt));
    // Replanning with the fast flag demonstrates that a cached receipt
    // can indeed describe bytes different from the authoritative source.
    await withCheckpoint(output, async (db) => clearPlan(db));
    const preview = await cli('plan', '--reuse-zip-checks=all');
    assert.equal(preview.phase, 'preview');
    assert.equal(preview.stages.hash.reused, true);
    assert.equal(preview.stages.partsReused.count, 1);
    assert.equal(preview.stages.partsKept.count, 0);
    assert.match(await contents(), /BBB/);
    assert.equal((await cli('status')).requiresStrictPlan, true);
    for (const action of ['apply', 'verify', 'sync', 'enrich', 'harvest'])
      await assert.rejects(cli(action), /preview-only/);
    await withCheckpoint(output, async (db) => {
      assert.throws(() => requireCompletedPlan(db), /preview-only/);
    });

    // A failed strict replan retains the hold even after clearing the old plan.
    await writeFile(source, 'not a zip');
    await assert.rejects(cli('plan'));
    assert.equal((await cli('status')).requiresStrictPlan, true);
    await assert.rejects(cli('apply'), /preview-only/);
    await writeFile(source, original);
    const verified = await cli('plan');
    assert.equal(verified.phase, 'planned');
    assert.equal(verified.stages.outcome, 'strict-preview-replaced');
    assert.equal(verified.stages.hash.taken, true);
    assert.equal(verified.stages.partsReused.count, 0);
    const returned = await cli('plan');
    assert.equal(returned.stages.outcome, 'existing-plan-returned');
    assert.equal(returned.rootId, verified.rootId);
    assert.notEqual(verified.rootId, preview.rootId);
    assert.match(await contents(), /AAA/);
    assert.doesNotMatch(await contents(), /BBB/);
    await withCheckpoint(output, async (db) => {
      assert.equal(meta(db, 'unverifiedZipPlan'), undefined);
      requireCompletedPlan(db);
    });
  }
);
