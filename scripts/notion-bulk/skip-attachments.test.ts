import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import type { Mutation, PageExportSnapshot } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { withArchive, type ArchiveFile } from './archive';
import { meta, putMeta, withCheckpoint, type PlannedFile } from './checkpoint';
import { buildPlan } from './plan';
import {
  applyPlan,
  HttpError,
  oversizedAttachments,
  progress,
  skippedAttachments,
  verifyPlan,
} from './transfer';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const target = {
  apiUrl: 'http://localhost',
  workspaceId: '01maa1wzkrgw4acxecbna9bk2nwc',
  userId: 'user-a',
  parentId: 'parent-a',
};
const LIMIT = 100;

/** A small server: a file node exists before, and apart from, its contents. */
function server() {
  const nodes = new Map<
    string,
    { type: string; parentId: string; name: string }
  >();
  const documents = new Map<string, YDoc>();
  const contents = new Map<string, Buffer>();
  const sent: string[] = [];
  const read = async (file: ArchiveFile) => {
    const chunks: Buffer[] = [];
    for await (const chunk of await file.stream()) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };
  const client = {
    target,
    rateLimitWaits: 0,
    rateLimitWaitMs: 0,
    async mutate(mutations: Mutation[]) {
      for (const mutation of mutations) {
        if (mutation.type === 'node.create')
          nodes.set(
            mutation.data.nodeId,
            new YDoc(mutation.data.data).getObject<{
              type: string;
              parentId: string;
              name: string;
            }>()
          );
        else if (mutation.type === 'document.update') {
          const id = mutation.data.documentId;
          const doc = documents.get(id) ?? new YDoc();
          doc.applyUpdate(mutation.data.data);
          documents.set(id, doc);
        }
      }
      return mutations.map(({ id }) => ({ id, status: 200 }));
    },
    async upload(row: PlannedFile, file: ArchiveFile) {
      if (!nodes.has(row.id))
        throw new HttpError('TUS creation returned HTTP 404', 404);
      const data = await read(file);
      contents.set(row.id, data);
      sent.push(row.path);
      return {
        hash: createHash('sha256').update(data).digest('hex'),
        verified: true,
      };
    },
    async download(id: string) {
      const data = contents.get(id);
      return data ? new Blob([new Uint8Array(data)]).stream() : null;
    },
    async awaitsContents(id: string) {
      return nodes.has(id) && !contents.has(id);
    },
    async snapshot(id: string) {
      const node = nodes.get(id);
      const held = [...nodes].filter(([, attrs]) => attrs.parentId === id);
      return {
        kind: node?.type ?? 'page',
        name: node?.name ?? 'Destination',
        children: held
          .filter(([, attrs]) => attrs.type === 'page')
          .map(([child]) => ({ id: child })),
        content: documents.get(id)?.getObject(),
        nextOffset: null,
        // Like the real export, only files whose contents arrived.
        files: held
          .filter(
            ([child, attrs]) => attrs.type === 'file' && contents.has(child)
          )
          .map(([child]) => ({ id: child })),
      } as unknown as PageExportSnapshot;
    },
  } as unknown as Parameters<typeof applyPlan>[1];
  return { client, nodes, documents, contents, sent };
}

async function imported(
  run: (context: {
    db: Parameters<typeof applyPlan>[0];
    rootId: string;
    host: ReturnType<typeof server>;
    apply: (
      skipOver?: number,
      onRemoved?: (file: { id: string; path: string }) => void,
      maxOperations?: number
    ) => Promise<number>;
  }) => Promise<void>
) {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-skip-'));
  try {
    const zip = new Zip();
    zip.addFile(
      'Top.html',
      Buffer.from(
        '<div class="page-body"><p>Before</p>' +
          ['small.pdf', 'exact.pdf', 'large.mp4', 'larger.zip']
            .map(
              (name) =>
                '<div class="source"><a href="Top/' +
                name +
                '">' +
                name +
                '</a></div>'
            )
            .join('') +
          '<p>After</p></div>'
      )
    );
    zip.addFile('Top/small.pdf', Buffer.alloc(10, 1));
    zip.addFile('Top/exact.pdf', Buffer.alloc(LIMIT, 2));
    zip.addFile('Top/large.mp4', Buffer.alloc(LIMIT + 1, 3));
    zip.addFile('Top/larger.zip', Buffer.alloc(LIMIT * 3, 4));
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    const output = join(temporary, 'output');
    await withCheckpoint(output, (db) =>
      withArchive(path, output, limits, async (archive) => {
        const { rootId } = await buildPlan(db, archive, 'Migration');
        const host = server();
        await run({
          db,
          rootId,
          host,
          apply: (skipOver, onRemoved, maxOperations = Infinity) =>
            applyPlan(
              db,
              host.client,
              archive,
              10,
              () => false,
              maxOperations,
              false,
              2,
              2,
              undefined,
              30_000,
              Date.now,
              [],
              undefined,
              skipOver,
              onRemoved
            ),
        });
      })
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

test('attachments over the limit keep their place, are counted apart, and arrive on a later run', async () => {
  await imported(async ({ db, rootId, host, apply }) => {
    await apply(LIMIT);
    assert.deepEqual(host.sent.toSorted(), ['Top/exact.pdf', 'Top/small.pdf']);
    const state = progress(db, LIMIT);
    assert.equal(state.attachments, 4);
    assert.equal(state.uploaded, 2);
    assert.equal(state.attachmentsSkipped, 2);
    assert.equal(state.attachmentsSkippedBytes, LIMIT * 4 + 1);
    assert.equal(state.complete, true);

    // The same checkpoint without the limit has work left, not failures.
    assert.equal(progress(db).complete, false);
    assert.equal('attachmentsSkipped' in progress(db), false);

    const skipped = skippedAttachments(db, LIMIT);
    assert.deepEqual(
      skipped.map(({ path, size, name, pagePath }) => ({
        path,
        size,
        name,
        pagePath,
      })),
      [
        {
          path: 'Top/larger.zip',
          size: LIMIT * 3,
          name: 'larger.zip',
          pagePath: 'Top.html',
        },
        {
          path: 'Top/large.mp4',
          size: LIMIT + 1,
          name: 'large.mp4',
          pagePath: 'Top.html',
        },
      ]
    );
    const page = skipped[0]!.pageId;
    const body = () => JSON.stringify(host.documents.get(page)!.getObject());
    for (const { id } of skipped) {
      assert.equal(host.nodes.get(id)?.type, 'file');
      assert(body().includes(id), 'the page points at the missing file');
    }

    const first = await verifyPlan(
      db,
      host.client,
      target,
      rootId,
      false,
      false,
      LIMIT
    );
    assert.equal(first.attachments, 2);
    assert.equal(first.attachmentsSkipped, 2);
    assert.equal(first.attachmentsSkippedBytes, LIMIT * 4 + 1);
    await assert.rejects(
      () => verifyPlan(db, host.client, target, rootId),
      /Finish apply/
    );
    putMeta(db, 'verification', first);

    // Raise the limit past one of them, then take it away.
    const before = body();
    const nodes = host.nodes.size;
    assert.equal(await apply(LIMIT * 2), 1);
    assert.deepEqual(host.sent.slice(2), ['Top/large.mp4']);
    assert.equal(progress(db, LIMIT * 2).attachmentsSkipped, 1);
    assert.equal(meta(db, 'verification'), undefined);
    assert.equal(await apply(), 1);
    assert.deepEqual(host.sent.slice(3), ['Top/larger.zip']);
    assert.equal(host.nodes.size, nodes);
    assert.equal(body(), before);
    assert.equal(progress(db).complete, true);
    const last = await verifyPlan(db, host.client, target, rootId);
    assert.equal(last.attachments, 4);
    assert.equal('attachmentsSkipped' in last, false);

    // Nothing is sent twice, and a finished run stays finished.
    assert.equal(await apply(LIMIT), 0);
    assert.equal(progress(db, LIMIT).attachmentsSkipped, 0);
    assert.equal(progress(db, LIMIT).complete, true);
  });
});

test('an interrupted run with a limit is still unfinished', async () => {
  await imported(async ({ db, host, apply }) => {
    // The root, the page and its four files, then one attachment.
    await apply(LIMIT, undefined, 7);
    assert.equal(host.sent.length, 1);
    assert.equal(progress(db, LIMIT).complete, false);
    await apply(LIMIT);
    assert.equal(host.sent.length, 2);
    assert.equal(progress(db, LIMIT).complete, true);
  });
});

test('a skipped attachment without a place at the destination fails verification', async () => {
  await imported(async ({ db, rootId, host, apply }) => {
    await apply(LIMIT);
    host.nodes.delete(skippedAttachments(db, LIMIT)[0]!.id);
    await assert.rejects(
      () => verifyPlan(db, host.client, target, rootId, false, false, LIMIT),
      /Missing place for a skipped attachment: Top\/larger\.zip/
    );
  });
});

test('an attachment deleted since the import does not hold back the others', async () => {
  await imported(async ({ db, host, apply }) => {
    await apply(LIMIT);
    const gone = skippedAttachments(db, LIMIT).find(
      ({ path }) => path === 'Top/large.mp4'
    )!;
    host.nodes.delete(gone.id);
    const removed: { id: string; path: string }[] = [];
    assert.equal(await apply(undefined, (file) => removed.push(file)), 1);
    assert.deepEqual(removed, [{ id: gone.id, path: gone.path }]);
    assert.deepEqual(host.sent.slice(2), ['Top/larger.zip']);
    assert.equal(progress(db).complete, false);
  });
});

test('a missing file still stops an import that has not finished', async () => {
  await imported(async ({ host, apply }) => {
    host.client.upload = async () => {
      throw new HttpError('TUS creation returned HTTP 404', 404);
    };
    await assert.rejects(() => apply(LIMIT), /HTTP 404/);
  });
});

test('the workspace limit is not raised for attachments left out on purpose', async () => {
  await imported(async ({ db }) => {
    const paths = (skipOver?: number) =>
      oversizedAttachments(db, 50n, skipOver).map(({ path }) => path);
    assert.deepEqual(paths(), [
      'Top/larger.zip',
      'Top/large.mp4',
      'Top/exact.pdf',
    ]);
    assert.deepEqual(paths(LIMIT), ['Top/exact.pdf']);
  });
});
