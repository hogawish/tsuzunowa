import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';

import { putMeta, withCheckpoint } from './checkpoint';
import { withPlan } from './page-check';
import {
  detached,
  idOf,
  target,
  tasks,
  withFolder,
  writeTasks,
} from './testing-page-check';

const page = idOf('old', 'page', 'Fix');
const row = idOf('old', 'record', 'row0');

const run = (...args: string[]) =>
  new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        join(import.meta.dirname, 'page-check-cli.ts'),
      ].concat(args),
      {
        cwd: join(import.meta.dirname, '..'),
        env: { ...process.env, TSUZUNOWA_MIGRATION_TOKEN: 'synthetic' },
      }
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (data) => (out += data));
    child.stderr.on('data', (data) => (err += data));
    child.on('close', (code) => resolve({ code, out, err }));
  });

test('reads Tsuzunowa, writes a repair file and changes nothing', () =>
  withFolder(async (folder) => {
    await writeTasks(folder);
    const old = join(folder, 'old');
    const bodies = await withPlan(old, (plan) => ({
      [page]: plan.body(page),
      [row]: null,
    }));
    const asked: string[] = [];
    const server = createServer((request, response) => {
      asked.push(request.method + ' ' + request.url);
      const url = request.url!.split('?')[0]!;
      const base = '/client/v1/workspaces/' + target.workspaceId;
      const id = /\/page-shares\/(\w+)\/export$/.exec(url)?.[1];
      const answer =
        url === '/config'
          ? {
              name: 'Test',
              avatar: '',
              version: 'test',
              sha: 'test',
              pathPrefix: null,
            }
          : url === base + '/'
            ? { id: target.workspaceId, user: { id: target.userId } }
            : url === base + '/page-shares/' + target.parentId
              ? { canEdit: true }
              : id && {
                  id,
                  name: 'Fix',
                  kind: 'page',
                  content: bodies[id as keyof typeof bodies] ?? null,
                  values:
                    id === row
                      ? { status: { type: 'text', value: 'Done' } }
                      : undefined,
                  files: [],
                  children: [page, row].map((child) => ({ id: child })),
                  nextOffset: null,
                };
      response.writeHead(answer ? 200 : 404, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(answer || {}));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const applied = {
        ...target,
        apiUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
      };
      await withCheckpoint(old, async (db) =>
        putMeta(db, 'destination', applied)
      );
      const before = await readFile(join(old, 'migration.sqlite'));
      const saved = {
        zip: join(folder, 'export.zip'),
        output: old,
        target: applied,
      };
      await writeFile(join(folder, 'run.json'), JSON.stringify(saved));
      const config = {
        run: join(folder, 'run.json'),
        proposed: join(folder, 'new'),
        output: join(folder, 'checks'),
        webUrl: 'https://notes.example',
      };
      const path = join(folder, 'check.json');
      await writeFile(path, JSON.stringify(config));
      const address =
        'https://notes.example/' + target.workspaceId + '/' + page;

      const found = await run(path, address);
      assert.equal(found.code, 0, found.err);
      assert.match(found.out, /Unchanged since the import/);
      assert.match(found.out, /Copy the text of the page "Fix"/);
      assert(asked.length > 3);
      assert(
        asked.every((line) => line.startsWith('GET ')),
        asked.join('\n')
      );
      const result = join(config.output, page);
      assert.deepEqual(
        JSON.parse(await readFile(join(result, 'repair-1.json'), 'utf8')),
        {
          ...saved,
          repairPreview: {
            kind: 'row-body',
            sourcePath: detached(1, 'Fix'),
            recordPath: tasks + '#row-0',
            mode: 'fill-empty',
          },
        }
      );
      assert.equal(
        await readFile(join(result, 'check.txt'), 'utf8'),
        found.out
      );
      assert.deepEqual(await readFile(join(old, 'migration.sqlite')), before);

      // Without the newer plan the row is open again, and the file that
      // named one is gone.
      asked.length = 0;
      await writeFile(path, JSON.stringify({ ...config, proposed: undefined }));
      const open = await run(path, address, '--offline');
      assert.equal(open.code, 0, open.err);
      assert.deepEqual(asked, []);
      assert.match(open.out, /Not read \(--offline\)/);
      assert.deepEqual(await readdir(result), ['check.txt']);

      for (const [args, message] of [
        [[path, address, '--apply'], /Usage/],
      ] as const) {
        const refused = await run(...args);
        assert.equal(refused.code, 1);
        assert.match(refused.err, message);
      }
      await writeFile(
        config.run,
        JSON.stringify({ ...saved, target: { ...applied, parentId: 'other' } })
      );
      const elsewhere = await run(path, address, '--offline');
      assert.equal(elsewhere.code, 1);
      assert.match(elsewhere.err, /not where this import was applied/);
    } finally {
      server.close();
    }
  }));
