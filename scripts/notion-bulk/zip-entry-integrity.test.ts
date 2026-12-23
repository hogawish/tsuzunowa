import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import Zip from 'adm-zip';

import { repeatsPartFileBytes, withArchive, type ArchiveFile } from './archive';
import type { PartFile } from './split-export';

const EXPORT = 'Export-00000000-0000-4000-8000-000000000001';
const INNER = 'ExportBlock-00000000-0000-4000-8000-000000000001';
const UPLOAD =
  EXPORT + '/attachments/00000000-0000-4000-9000-000000000001/pack.zip';
const PAGE = 'Page ' + '1'.repeat(32) + '.html';
const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const zip = (files: Record<string, Buffer | string>) => {
  const archive = new Zip();
  for (const [name, content] of Object.entries(files))
    archive.addFile(name, Buffer.from(content as string));
  return archive.toBuffer();
};

test('numbered wrappers inside a part expose their actual page', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zip-entry-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'nested.zip');
  await writeFile(
    path,
    zip({
      [EXPORT + '-Part-1.zip']: zip({
        [INNER + '-Part-1.zip']: zip({ [PAGE]: '<p>inside</p>' }),
      }),
    })
  );
  await withArchive(path, root, limits, async (files) =>
    assert.deepEqual([...files.keys()], [PAGE])
  );
});

test('unknown ZIP-only contents inside a part are rejected rather than silently omitted', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zip-entry-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'ambiguous.zip');
  await writeFile(
    path,
    zip({
      [EXPORT + '-Part-1.zip']: zip({
        'payload.zip': zip({ [PAGE]: '<p>unknown</p>' }),
      }),
    })
  );
  await assert.rejects(
    withArchive(path, root, limits, async () => {}),
    /Ambiguous ZIP-only part/
  );
});

test('explicit upload ZIPs stay packed even without an outer numbered wrapper', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zip-entry-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'direct.zip');
  const packed = zip({ [PAGE]: '<p>uploaded</p>' });
  await writeFile(path, zip({ [UPLOAD]: packed }));
  await withArchive(path, root, limits, async (files) => {
    assert.deepEqual([...files.keys()], [UPLOAD]);
    assert.equal(files.get(UPLOAD)!.size, packed.length);
  });
});

test('a numbered wrapper mixed with non-ZIP content cannot be silently ignored', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'zip-entry-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mixed = zip({
    [INNER + '-Part-1.zip']: zip({ [PAGE]: '<p>inside</p>' }),
    'Outside.html': '<p>outside</p>',
  });
  for (const [name, bytes] of [
    ['in-part', zip({ [EXPORT + '-Part-1.zip']: mixed })],
    ['root', mixed],
  ] as const) {
    await t.test(name, async () => {
      const path = join(root, name + '.zip');
      await writeFile(path, bytes);
      await assert.rejects(
        withArchive(path, root, limits, async () => {}),
        /Mixed numbered ZIP wrapper/
      );
      // Legacy inventories keep the exact old opaque paths, not new nodes.
      await withArchive(
        path,
        root,
        limits,
        async (files) =>
          assert.deepEqual(
            [...files.keys()].sort(),
            [INNER + '-Part-1.zip', 'Outside.html'].sort()
          ),
        undefined,
        undefined,
        true
      );
    });
  }
});

test('repeat digests enforce declared byte sizes and close failed readers', async (t) => {
  const file = (
    number: number,
    stream: () => Promise<Readable>
  ): ArchiveFile & PartFile => ({
    size: 8,
    crc32: 1,
    part: { exportId: EXPORT, number },
    stream,
  });
  const first = file(1, async () => Readable.from([Buffer.alloc(8)]));
  for (const bytes of [3, 9])
    await t.test('declared size vs ' + bytes, async () => {
      let closed = false;
      const other = file(2, async () =>
        Readable.from(
          (async function* () {
            try {
              yield Buffer.alloc(bytes);
            } finally {
              closed = true;
            }
          })()
        )
      );
      await assert.rejects(
        repeatsPartFileBytes(first, other, new WeakMap()),
        /ZIP entry.*declared size/
      );
      assert.equal(closed, true);
    });
  await t.test('reader error', async () => {
    let closed = false;
    const other = file(2, async () =>
      Readable.from(
        (async function* () {
          try {
            yield Buffer.alloc(4);
            throw new Error('synthetic read failure');
          } finally {
            closed = true;
          }
        })()
      )
    );
    await assert.rejects(
      repeatsPartFileBytes(first, other, new WeakMap()),
      /synthetic read failure/
    );
    assert.equal(closed, true);
  });
});
