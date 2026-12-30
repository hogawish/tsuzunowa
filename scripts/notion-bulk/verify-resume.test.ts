import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { meta, withCheckpoint } from './checkpoint';
import {
  type ApplyProgress,
  applyPlan,
  HttpError,
  verifyPlan,
  type VerifyOptions,
} from './transfer';

const PAGES = 250;
const target = {
  apiUrl: 'https://example.invalid',
  workspaceId: 'workspace',
  userId: 'user',
  parentId: 'parent',
};
const sha = (data: string) => createHash('sha256').update(data).digest('hex');

/** An import that has been applied, and the server that holds it. */
async function finished(
  t: TestContext,
  run: (context: {
    db: DatabaseSync;
    names: Map<string, string>;
    contents: Map<string, string>;
    extra: Map<string, string[]>;
    reads: string[];
    downloads: string[];
    busiest: () => number;
    beforeRead: (hook: (id: string) => void) => void;
    verify: (
      options?: VerifyOptions,
      edited?: boolean,
      added?: boolean
    ) => ReturnType<typeof verifyPlan>;
  }) => Promise<void>
) {
  const directory = await mkdtemp(join(tmpdir(), 'tsuzunowa-verify-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withCheckpoint(directory, async (db) => {
    const names = new Map([['root', 'Root']]);
    const contents = new Map<string, string>();
    const extra = new Map<string, string[]>();
    const reads: string[] = [];
    const downloads: string[] = [];
    const node = db.prepare(
      'INSERT INTO nodes(id,path,parent_id,attrs,created) VALUES(?,?,?,?,1)'
    );
    const file = db.prepare(
      'INSERT INTO files(id,owner,path,size,hash,verified) VALUES(?,?,?,?,?,?)'
    );
    const attrs = (parentId: string, name: string) =>
      JSON.stringify({ type: 'page', parentId, name });
    db.exec('BEGIN');
    node.run('root', '#root', 'parent', attrs('parent', 'Root'));
    for (let index = 0; index < PAGES; index++) {
      const id = 'page-' + String(index).padStart(3, '0');
      names.set(id, 'Page ' + index);
      node.run(id, id + '.html', 'root', attrs('root', 'Page ' + index));
    }
    // The last of them was sent with its readback put off.
    for (const [index, verified] of [1, 1, 1, 0].entries()) {
      const id = 'file-' + index;
      contents.set(id, 'contents ' + index);
      file.run(
        id,
        'page-00' + index,
        id + '.bin',
        10,
        sha('contents ' + index),
        verified
      );
    }
    db.exec('COMMIT');

    let inFlight = 0;
    let most = 0;
    let hook: (id: string) => void = () => {};
    const client = {
      target,
      rateLimitWaits: 0,
      rateLimitWaitMs: 0,
      async snapshot(id: string) {
        if (id === 'parent')
          return { children: [{ id: 'root' }], nextOffset: null };
        most = Math.max(most, ++inFlight);
        try {
          await wait(1);
          hook(id);
          reads.push(id);
          return {
            kind: 'page',
            name: names.get(id),
            children: [
              ...(id === 'root'
                ? [...names.keys()].filter((name) => name !== 'root')
                : []),
              ...(extra.get(id) ?? []),
            ].map((child) => ({ id: child })),
            files: [...contents.keys()]
              .filter((name) => id === 'page-00' + name.slice(5))
              .map((name) => ({ id: name })),
            nextOffset: null,
            transfer: {},
          };
        } finally {
          inFlight--;
        }
      },
      async download(id: string) {
        downloads.push(id);
        const data = contents.get(id);
        return data === undefined ? null : new Response(data).body;
      },
    } as unknown as Parameters<typeof verifyPlan>[1];
    await run({
      db,
      names,
      contents,
      extra,
      reads,
      downloads,
      busiest: () => most,
      beforeRead: (next) => {
        hook = next;
      },
      verify: (options, edited = false, added = false) =>
        verifyPlan(db, client, target, 'root', edited, added, undefined, {
          retryDelays: [],
          ...options,
        }),
    });
  });
}

const left = (db: DatabaseSync) =>
  Number(db.prepare('SELECT count(*) n FROM verify_checks').get()!.n);

test('pages are read side by side, each once, up to the limit set', async (t) => {
  await finished(t, async ({ db, reads, busiest, verify }) => {
    const reports: ApplyProgress[] = [];
    const result = await verify({
      concurrency: 5,
      onProgress: (state) => reports.push(state),
      progressIntervalMs: 0,
    });
    assert.equal(result.pages, PAGES + 1);
    assert.equal(reads.length, PAGES + 1);
    assert.equal(new Set(reads).size, PAGES + 1);
    assert.equal(busiest(), 5);
    const pages = reports.filter(({ phase }) => phase === 'pages');
    assert.deepEqual(
      [pages[0]!.done, pages.at(-1)!.done, pages.at(-1)!.total],
      [0, PAGES + 1, PAGES + 1]
    );
    assert.equal(pages.at(-1)!.remainingMs, 0);
    assert.deepEqual(meta(db, 'verification'), result);
    assert.equal(left(db), 0);
  });
});

test('attachments are read back only when asked, or when apply never did', async (t) => {
  await finished(t, async ({ db, contents, downloads, verify }) => {
    const first = await verify();
    assert.deepEqual(downloads, ['file-3']);
    assert.equal(first.attachments, 4);
    assert.equal(first.attachmentsReadBack, 1);

    downloads.length = 0;
    assert.equal((await verify()).attachmentsReadBack, 0);
    assert.deepEqual(downloads, []);

    const full = await verify({ checkAttachments: true });
    assert.equal(full.attachmentsReadBack, 4);
    assert.equal(downloads.length, 4);

    // Damage is found by a full check, and then not forgotten by a short one.
    contents.set('file-1', 'damaged');
    await verify();
    for (const checkAttachments of [true, false])
      await assert.rejects(
        () => verify({ checkAttachments }),
        /Attachment SHA-256 mismatch: file-1\.bin/
      );
    contents.set('file-1', 'contents 1');
    await verify();

    // Contents that are gone show on the page, without reading any of them.
    contents.delete('file-2');
    await assert.rejects(() => verify(), /Attachment references differ/);
    assert.equal(left(db) > 0, true);
  });
});

test('a verification that ended early carries on where it was', async (t) => {
  await finished(t, async ({ db, names, reads, beforeRead, verify }) => {
    // The connection goes away part of the way through.
    let count = 0;
    beforeRead(() => {
      if (++count > 150) throw new HttpError('gone', 400);
    });
    await assert.rejects(() => verify({ resume: true }), /gone/);
    const kept = left(db);
    assert.equal(kept, 150);
    const started = meta<{ at: string }>(db, 'verify-started')!.at;

    // Stopped by hand.
    beforeRead(() => {});
    reads.length = 0;
    await assert.rejects(
      () => verify({ resume: true, stop: () => reads.length >= 20 }),
      /Verification stopped/
    );
    assert.equal(left(db), kept + reads.length);
    assert.equal(meta(db, 'verification'), undefined);

    const done = left(db);
    reads.length = 0;
    const result = await verify({ resume: true });
    assert.equal(reads.length, PAGES + 1 - done);
    assert.equal(result.pages, PAGES + 1);
    assert.equal(result.checkedSince, started);

    // One that ended is not carried on from, and neither is one told not to.
    reads.length = 0;
    const again = await verify({ resume: true });
    assert.equal(reads.length, PAGES + 1);
    assert.equal('checkedSince' in again, false);
    names.set('page-200', 'Renamed');
    await assert.rejects(() => verify({ resume: true }), /title mismatch/);
    reads.length = 0;
    names.set('page-200', 'Page 200');
    await verify();
    assert.equal(reads.length, PAGES + 1);
  });
});

test('a strict verification can be finished as a tolerant one, not the reverse', async (t) => {
  await finished(t, async ({ db, names, extra, reads, verify }) => {
    names.set('page-200', 'Renamed');
    await assert.rejects(() => verify({ resume: true }), /title mismatch/);
    const kept = left(db);
    assert(kept > 100);
    extra.set('page-240', ['typed-1']);
    reads.length = 0;
    await assert.rejects(
      () =>
        verify({ resume: true, stop: () => left(db) >= kept + 1 }, true, true),
      /Verification stopped/
    );
    const result = await verify({ resume: true }, true, true);
    assert.equal(reads.length, PAGES + 1 - kept);
    assert.equal(result.pages, PAGES + 1);
    assert.deepEqual(
      result.editedTitles?.map(({ id, current }) => [id, current]),
      [['page-200', 'Renamed']]
    );
    assert.deepEqual(result.addedNodes, ['typed-1']);

    // What a tolerant run let pass is read again by a strict one.
    await assert.rejects(
      () => verify({ resume: true, stop: () => reads.length > 400 }, true),
      /Hierarchy mismatch/
    );
    names.set('page-200', 'Page 200');
    extra.clear();
    reads.length = 0;
    await verify({ resume: true });
    assert.equal(reads.length, PAGES + 1);
  });
});

test('sending another attachment drops what an unfinished verification found', async (t) => {
  await finished(t, async ({ db, verify }) => {
    await assert.rejects(
      () => verify({ resume: true, stop: () => left(db) > 0 }),
      /Verification stopped/
    );
    assert(left(db) > 0);
    db.exec("UPDATE files SET hash=NULL, verified=0 WHERE id='file-0'");
    const upload = {
      target,
      rateLimitWaits: 0,
      rateLimitWaitMs: 0,
      upload: async () => ({ hash: sha('contents 0'), verified: true }),
    } as unknown as Parameters<typeof applyPlan>[1];
    const source = { size: 10 } as unknown as Parameters<
      typeof applyPlan
    >[2] extends ReadonlyMap<string, infer File>
      ? File
      : never;
    await applyPlan(
      db,
      upload,
      new Map([['file-0.bin', source]]),
      10,
      () => false
    );
    assert.equal(left(db), 0);
    assert.equal(meta(db, 'verify-started'), undefined);
  });
});
