import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';

import Zip from 'adm-zip';

import type { Mutation, PageExportSnapshot } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  fingerprintZip,
  listedParts,
  repeatsPartFileBytes,
  withArchive,
  type ArchiveFile,
  type FingerprintedZip,
} from './archive';
import { sourcePrefix, withArchiveSet } from './archive-set';
import {
  attributes,
  hasMigrationWrites,
  meta,
  putMeta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan, planDifferences } from './plan';
import { buildSourceUnion } from './source-union';
import {
  assertDistinctParts,
  exportPart,
  partRanges,
  splitExports,
} from './split-export';
import { applyPlan, verifyPlan } from './transfer';

// Everything here is invented.
const PARENT = '1'.repeat(32),
  CHILD = '2'.repeat(32),
  TASKS = '3'.repeat(32),
  ROW = '4'.repeat(32),
  OTHER = '5'.repeat(32),
  TOP = '6'.repeat(32);
const EXPORT = 'Export-00000000-0000-4000-8000-000000000001';
const ELSEWHERE = 'ExportBlock-00000000-0000-4000-8000-000000000002';
const limits = { maxEntries: 1000, maxExpandedBytes: 1024 ** 2 };
type Files = Record<string, string | Buffer>;

const page = (name: string, body: string, header = '') =>
  `<html><body><article class="page sans"><header><h1 class="page-title">${name}</h1>${header}</header><div class="page-body">${body}</div></article></body></html>`;
const folder = 'Private & Shared/';
// The parts of one export, each depending on something in another one.
const parts: Files[] = [
  {
    [folder + `Parent ${PARENT}.html`]: page(
      'Parent',
      `<p>Parent text</p><img src="Parent/photo.png"><a href="Parent/Child%20${CHILD}.html">To the child</a>`
    ),
    [folder + `Parent/Tasks ${TASKS}.csv`]: 'Name,State\nRow,Ready\n',
  },
  {
    [folder + 'Parent/inside.png']: 'an image beside its page',
    [folder + `Top ${TOP}.html`]: page('Top', '<img src="Parent/inside.png">'),
  },
  {
    [folder + `Parent/Child ${CHILD}.html`]: page(
      'Child',
      `<p>Child text</p><a href="../Top%20${TOP}.html">To the top</a>`
    ),
    [folder + 'Parent/photo.png']: 'an image away from its page',
  },
  {
    [folder + `Parent/Tasks/Row ${ROW}.html`]: page(
      'Row',
      '<p>Row text</p><img src="../photo.png">',
      '<table class="properties"><tbody><tr class="property-row property-row-select"><th>State</th><td><span class="selected-value">Ready</span></td></tr></tbody></table>'
    ),
  },
];
const zipped = (files: Files) => {
  const zip = new Zip();
  for (const [name, content] of Object.entries(files))
    zip.addFile(name, Buffer.from(content as string)).header.time = new Date(
      '2026-01-01T00:00:00'
    );
  return zip.toBuffer();
};
const bundle = (numbers: number[], id = EXPORT, from = parts) =>
  zipped(
    Object.fromEntries(
      numbers.map((number) => [
        `${id}-Part-${number}.zip`,
        zipped(from[number - 1]!),
      ])
    )
  );

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'split-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const save = async (name: string, content: Buffer) => {
    const path = join(root, name);
    await writeFile(path, content);
    return path;
  };
  return { root, save };
}

const read = (updates: { payload: string }[]) => {
  const doc = new YDoc();
  for (const { payload } of updates) {
    const mutation = JSON.parse(payload) as Extract<
      Mutation,
      { type: 'document.update' }
    >;
    doc.applyUpdate(mutation.data.data);
  }
  return doc.getObject() as { blocks?: Record<string, unknown> };
};

/** A plan with every generated ID replaced by what it stands for. */
function describe(db: Parameters<Parameters<typeof withCheckpoint>[1]>[0]) {
  const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
  const files = db.prepare('SELECT * FROM files').all() as {
    id: string;
    owner: string;
    path: string;
    size: number;
  }[];
  const names = new Map(
    nodes.map(({ id, path }) => [id, '<' + path.split('#file-')[0] + '>'])
  );
  for (const { id, path } of files) names.set(id, '<file ' + path + '>');
  const plain = (value: unknown) =>
    JSON.stringify(value).replace(
      /\b[0-9a-z]{26}[a-z]{2}\b/g,
      (id) => names.get(id) ?? '#'
    );
  return {
    nodes: nodes
      .map((node) => ({
        node: names.get(node.id),
        parent: names.get(node.parent_id) ?? node.parent_id,
        attributes: plain(attributes(node)),
        body: Object.values(
          read(
            db
              .prepare(
                'SELECT payload FROM body_updates WHERE node_id=? ORDER BY position'
              )
              .all(node.id) as { payload: string }[]
          ).blocks ?? {}
        )
          .map(plain)
          .sort(),
      }))
      .sort((a, b) => (a.node! < b.node! ? -1 : 1)),
    files: files
      .map(({ owner, path, size }) => ({
        owner: names.get(owner),
        path,
        size,
      }))
      .sort((a, b) => (a.owner! + a.path < b.owner! + b.path ? -1 : 1)),
  };
}

async function planned(
  output: string,
  open: (
    run: (
      archive: ReadonlyMap<string, ArchiveFile>,
      whole: boolean
    ) => Promise<unknown>
  ) => Promise<unknown>,
  parents?: Parameters<typeof buildPlan>[4]
) {
  await mkdir(output, { recursive: true });
  let result: unknown;
  await withCheckpoint(output, (db) =>
    open(async (archive, whole) => {
      const summary = await buildPlan(
        db,
        archive,
        'Trial',
        undefined,
        parents,
        false,
        undefined,
        whole ? undefined : await buildSourceUnion(archive)
      );
      result = { summary, plan: describe(db) };
      if (summary.unassignedExportAttachments)
        assert.equal(
          planDifferences(summary).find(
            ({ code }) => code === 'export-attachment-unassigned'
          )?.count,
          summary.unassignedExportAttachments
        );
    })
  );
  const { summary, plan } = result as {
    summary: Awaited<ReturnType<typeof buildPlan>>;
    plan: ReturnType<typeof describe>;
  };
  // Of several equally deep pages, the first one read is named.
  const { rootId: _, deepestNesting, ...counts } = summary;
  return { counts: { ...counts, depth: deepestNesting?.depth }, plan };
}

test('part names are read inside the ZIP, and only Notion part names count', () => {
  const entry = { uncompressedSize: 1, crc32: 2 };
  assert.equal(exportPart(EXPORT + '-Part-12.zip', entry)?.number, 12);
  assert.equal(
    exportPart('folder/' + ELSEWHERE + '-Part-1.zip', entry)?.exportId,
    ELSEWHERE.toLowerCase()
      .replace(/-/g, '')
      .replace('exportblock', 'exportblock-')
  );
  for (const name of [
    'Export-x-Part-1.zip',
    'Holiday-Part-1.zip',
    EXPORT + '.zip',
    EXPORT + '-Part-1.zip.html',
  ])
    assert.equal(exportPart(name, entry), undefined);
  for (const number of [
    '0',
    '00',
    '01',
    '00012',
    '100000',
    '999999999999999999',
    '-1',
    '+1',
    '1.0',
    '1e2',
  ])
    assert.throws(
      () => exportPart(EXPORT + '-Part-' + number + '.zip', entry),
      /canonical positive/
    );
  assert.throws(
    () =>
      assertDistinctParts([
        { path: 'a', parts: [exportPart(EXPORT + '-Part-1.zip', entry)!] },
        {
          path: 'b',
          parts: [
            exportPart(
              EXPORT.replace(/-/g, '').replace('Export', 'Export-') +
                '-Part-1.zip',
              entry
            )!,
          ],
        },
      ]),
    /present twice/
  );
  assert.equal(partRanges([1, 2, 3, 7, 9, 10]), '1-3, 7, 9-10');
  const [found] = splitExports([
    {
      path: 'b',
      parts: [3, 5].map((number) => ({
        exportId: 'e',
        number,
        size: 1,
        crc32: 1,
      })),
    },
  ]);
  assert.deepEqual(found!.missing, [1, 2, 4]);
  assert.throws(
    () =>
      splitExports([
        {
          path: 'a',
          parts: [{ exportId: 'a', number: 99_999, size: 1, crc32: 1 }],
        },
        {
          path: 'b',
          parts: [{ exportId: 'b', number: 99_999, size: 1, crc32: 1 }],
        },
      ]),
    /metadata limit/
  );
});

test('bundles of one export plan exactly as the undivided export does', async (t) => {
  const { root, save } = await workspace(t);
  const whole = await save('whole.zip', zipped(Object.assign({}, ...parts)));
  // The downloads were renamed, and against their order.
  const paths = [
    await save('z.zip', bundle([1, 2])),
    await save('a.zip', bundle([3, 4])),
  ];
  const single = (path: string) =>
    planned(path + '-out', (run) =>
      withArchive(path, path + '-out', limits, (archive) => run(archive, true))
    );
  const expected = await single(whole);
  assert.equal(expected.counts.attachments, 3);
  assert.equal(expected.counts.records, 1);
  assert.equal(expected.counts.databases, 1);
  assert.deepEqual(expected.counts.unresolvedParents, []);
  assert.deepEqual(expected.counts.rowBodyDifferences, []);
  const text = JSON.stringify(expected.plan);
  for (const words of ['Parent text', 'Child text', 'Row text'])
    assert(text.includes(words));

  assert.deepEqual(
    await single(await save('parts.zip', bundle([1, 2, 3, 4]))),
    expected
  );
  const sources = await Promise.all(paths.map((path) => fingerprintZip(path)));
  for (const [index, order] of [
    sources,
    [...sources].reverse(),
    // The same download listed twice is still one download.
    [...sources, await fingerprintZip(await save('c.zip', bundle([1, 2])))],
  ].entries()) {
    const output = join(root, 'bundles-' + index);
    assert.deepEqual(
      await planned(output, (run) =>
        withArchiveSet(order, output, limits, async (archive, layout) => {
          assert.equal(layout.whole, true);
          assert.deepEqual(layout.splitExports[0]!.parts, [1, 2, 3, 4]);
          assert.deepEqual(layout.splitExports[0]!.missing, []);
          return run(archive, layout.whole);
        })
      ),
      expected
    );
  }
});

test('a bundle of nothing but attachments belongs to the pages of another one', async (t) => {
  const { root, save } = await workspace(t);
  const everything: Files = Object.assign({}, ...parts);
  const pick = (wanted: (name: string) => boolean): Files =>
    Object.fromEntries(
      Object.entries(everything).filter(([name]) => wanted(name))
    );
  const divided = [
    pick((name) => /\.(html|csv)$/.test(name)),
    pick((name) => name.endsWith('/photo.png')),
    pick((name) => name.endsWith('/inside.png')),
  ];
  const whole = await save('whole.zip', zipped(everything));
  const expected = await planned(join(root, 'whole'), (run) =>
    withArchive(whole, join(root, 'whole'), limits, (archive) =>
      run(archive, true)
    )
  );
  assert.equal(expected.counts.attachments, 3);
  const sources = await Promise.all(
    [
      await save('pages.zip', bundle([1], EXPORT, divided)),
      await save('attachments.zip', bundle([2, 3], EXPORT, divided)),
    ].map((path) => fingerprintZip(path))
  );
  const joined = join(root, 'joined');
  assert.deepEqual(
    await planned(joined, (run) =>
      withArchiveSet(sources, joined, limits, (archive, layout) => {
        assert.equal(layout.whole, true);
        return run(archive, layout.whole);
      })
    ),
    expected
  );

  // The same bundles, with an independent export in the set.
  const other = await save(
    'other.zip',
    zipped({ [`Other ${OTHER}.html`]: page('Other', '<p>Other text</p>') })
  );
  const mixed = join(root, 'mixed');
  const { counts, plan } = await planned(mixed, async (run) =>
    withArchiveSet(
      [...sources, await fingerprintZip(other)],
      mixed,
      limits,
      (archive, layout) => {
        assert.equal(layout.whole, false);
        return run(archive, layout.whole);
      }
    )
  );
  assert.equal(counts.attachments, 3);
  assert.equal(counts.pages, expected.counts.pages + 1);
  assert.deepEqual(
    plan.files.map(({ size }) => size).sort(),
    expected.plan.files.map(({ size }) => size).sort()
  );
});

// The layout that keeps every upload in one folder, away from the pages.
const INNER = '7'.repeat(32),
  TEAM = '8'.repeat(32),
  UPLOADED = '9'.repeat(32);
const exportFolder = EXPORT + '/';
const upload = (number: number, name: string) =>
  `attachments/00000000-0000-4000-9000-00000000000${number}/${name}`;
const shown = (path: string) =>
  `<figure class="block file"><a href="${path}">${path.split('/').at(-1)}</a></figure>`;
const uploads: Files = {
  [upload(1, 'photo.png')]: 'a photo',
  [upload(2, 'saved page.html')]: page('Not a Notion page', '<p>Upload</p>'),
  [upload(3, 'numbers.csv')]: 'Name,Amount\nNot a row,1\n',
  [upload(4, 'pack.zip')]: zipped({ 'Inside.html': page('Packed', '') }),
  [upload(5, 'everywhere.png')]: 'in two parts of one bundle',
  [upload(6, 'across.png')]: 'in two bundles',
  // Shown by a link in a property, or by nothing at all.
  [upload(7, `Draft ${UPLOADED}.html`)]: page('Linked upload', ''),
  [upload(8, 'Forgotten.html')]: page('Unused upload', ''),
  [upload(9, 'forgotten.csv')]: 'Name\nUnused\n',
};
const documents: Files = {
  [folder + `Parent ${PARENT}.html`]: page(
    'Parent',
    `<p>Parent text</p><img src="../${upload(1, 'photo.png')}"><img src="../${upload(5, 'everywhere.png')}">` +
      `<p><a href="https://app.notion.com/p/Child-${CHILD}">To the child</a> <a href="https://app.notion.com/p/Guide-${TOP}?pvs=4">To the guide</a></p>`
  ),
  [folder + `Parent/Tasks ${TASKS}.csv`]: 'Name,State\nRow,Ready\n',
  [folder + `Parent/Tasks/Row ${ROW}.html`]: page(
    'Row',
    `<p>Row text</p>${shown('../../../' + upload(3, 'numbers.csv'))}`,
    `<table class="properties"><tbody><tr class="property-row property-row-select"><th>State</th><td><span class="selected-value">Ready</span></td></tr><tr class="property-row property-row-file"><th>Files</th><td><a href="../../../${encodeURI(upload(7, `Draft ${UPLOADED}.html`))}">Draft</a></td></tr></tbody></table>`
  ),
  [folder + `Parent/Child ${CHILD}.html`]: page(
    'Child',
    `<p>Child text</p>${shown(encodeURI('../../' + upload(2, 'saved page.html')))}<img src="../../${upload(6, 'across.png')}">`
  ),
  [`Team One/${TEAM}/Guide ${TOP}.html`]: page(
    'Guide',
    `<p>Guide text</p>${shown('../../' + upload(4, 'pack.zip'))}<a href="Guide/Inner%20${INNER}.html">Inner</a>`
  ),
  [`Team One/${TEAM}/Guide/Inner ${INNER}.html`]: page(
    'Inner',
    `<p>Inner text</p><img src="../../../${upload(1, 'photo.png')}">`
  ),
};
const under = (files: Files): Files =>
  Object.fromEntries(
    Object.entries(files).map(([name, content]) => [
      exportFolder + name,
      content,
    ])
  );
const choose = (files: Files, ...words: string[]): Files =>
  Object.fromEntries(
    Object.entries(files).filter(([name]) =>
      words.some((word) => name.includes(word))
    )
  );
const collected = [
  {
    ...choose(documents, 'Parent ', 'Tasks'),
    ...choose(uploads, 'everywhere'),
  },
  {
    ...choose(documents, 'Child', 'Team One'),
    ...choose(uploads, 'everywhere', 'across'),
  },
  choose(uploads, 'photo', 'saved', 'numbers', 'across', 'Draft', 'orgotten'),
  // A part whose only file is itself a ZIP somebody uploaded.
  choose(uploads, 'pack'),
].map(under);

test('uploads kept in one folder reach their pages from any part or bundle', async (t) => {
  const { root, save } = await workspace(t);
  const single = (path: string, parents?: Parameters<typeof buildPlan>[4]) =>
    planned(
      path + (parents ? '-placed' : '-out'),
      (run) =>
        withArchive(path, path + '-out', limits, (archive) =>
          run(archive, true)
        ),
      parents
    );
  const whole = await save(
    'whole.zip',
    zipped(Object.assign({}, ...collected))
  );
  const expected = await single(whole);
  assert.equal(expected.counts.pages, 4, 'no upload became a page');
  assert.equal(expected.counts.databases, 1);
  assert.equal(expected.counts.records, 1);
  assert.equal(expected.counts.attachments, 7);
  assert.equal(expected.counts.unassignedExportAttachments, 3);
  assert.equal(expected.counts.rewrittenLinks, 3);
  assert.deepEqual(expected.counts.rowBodyDifferences, []);
  const text = JSON.stringify(expected.plan);
  for (const name of ['Not a Notion page', 'Packed', 'upload"', 'Not a row'])
    assert(!text.includes(name), name);

  // The export's own folder changes nothing but the paths.
  const bare = await single(
    await save('bare.zip', zipped({ ...documents, ...uploads }))
  );
  // Without that folder an upload cannot be told from a page by its place.
  assert.equal(
    expected.counts.unresolvedParents.length,
    bare.counts.unresolvedParents.filter(
      (path) => !path.startsWith('attachments/')
    ).length
  );
  const placed = await single(
    whole,
    new Map(
      [PARENT, TOP].map((id) => [id, { kind: 'page' as const, parent: null }])
    )
  );
  assert.deepEqual(placed.counts.unresolvedParents, []);
  assert(
    !JSON.stringify(placed.plan.nodes.map(({ parent }) => parent)).includes(
      EXPORT + '>'
    )
  );

  assert.deepEqual(
    await single(
      await save('parts.zip', bundle([1, 2, 3, 4], EXPORT, collected))
    ),
    expected
  );
  const sources = await Promise.all(
    [
      await save('pages.zip', bundle([1, 2], EXPORT, collected)),
      await save('uploads.zip', bundle([3, 4], EXPORT, collected)),
    ].map((path) => fingerprintZip(path))
  );
  const joined = join(root, 'joined');
  assert.deepEqual(
    await planned(joined, (run) =>
      withArchiveSet(sources, joined, limits, (archive, layout) => {
        assert.equal(layout.whole, true);
        assert.equal(layout.splitExports[0]!.repeatedFiles, 2);
        return run(archive, layout.whole);
      })
    ),
    expected
  );

  const other = await fingerprintZip(
    await save(
      'other.zip',
      zipped({ [`Other ${OTHER}.html`]: page('Other', '<p>Other text</p>') })
    )
  );
  const mixed = join(root, 'mixed');
  const { counts } = await planned(mixed, (run) =>
    withArchiveSet([...sources, other], mixed, limits, (archive, layout) =>
      run(archive, layout.whole)
    )
  );
  assert.deepEqual(counts.sourceConflicts, []);
  assert.equal(counts.pages, expected.counts.pages + 1);
  assert.equal(counts.databases, 1);
  assert.equal(counts.attachments, 7);
  assert.equal(counts.rewrittenLinks, 3);
});

test('a part of nothing but ZIP uploads is unpacked only for earlier plans', async (t) => {
  const { root, save } = await workspace(t);
  const path = await save('uploads.zip', bundle([4], EXPORT, collected));
  const names = (unpackParts: boolean) =>
    withArchive(
      path,
      root,
      limits,
      async (files) => [...files.keys()],
      undefined,
      undefined,
      unpackParts
    );
  assert.deepEqual(await names(false), [exportFolder + upload(4, 'pack.zip')]);
  assert.deepEqual(await names(true), ['Inside.html']);
});

test('repeat byte checks stream candidates once within an inventory and do not read unrelated entries', async () => {
  const reads = [0, 0, 0, 0];
  const file = (index: number) => ({
    size: 4,
    crc32: crc32(Buffer.from('same')),
    part: { exportId: EXPORT, number: index + 1 },
    stream: async () => {
      throw new Error('Detached readers must reopen');
    },
    reopen: async () => {
      reads[index] = (reads[index] ?? 0) + 1;
      return Readable.from(
        (async function* () {
          yield Buffer.from('sa');
          yield Buffer.from('me');
        })()
      );
    },
  });
  const [first, second, third, unrelated] = [0, 1, 2, 3].map(file);
  const hashes = new WeakMap();
  assert(await repeatsPartFileBytes(first!, second!, hashes));
  assert(await repeatsPartFileBytes(first!, third!, hashes));
  assert.deepEqual(reads, [1, 1, 1, 0]);
  assert.equal(
    await repeatsPartFileBytes(first!, { ...unrelated!, size: 5 }, hashes),
    false
  );
  assert.equal(
    await repeatsPartFileBytes(
      first!,
      { ...unrelated!, part: { exportId: ELSEWHERE, number: 4 } },
      hashes
    ),
    false
  );
  assert.deepEqual(reads, [1, 1, 1, 0]);
  assert(await repeatsPartFileBytes(first!, second!, new WeakMap()));
  assert.deepEqual(
    reads,
    [2, 2, 1, 0],
    'a new inventory does not reuse a previous fingerprint scope'
  );
});

test('CRC-matching repeated paths still reject different file bytes', async (t) => {
  const { root, save } = await workspace(t);
  // Synthetic equal-length checksum collision. SHA-256 is used only to
  // verify that these payload bytes remain distinct during deduplication.
  const a = Buffer.from('8c418704ae2e8cd0', 'hex');
  const b = Buffer.from('2e72406813c87cd1', 'hex');
  assert.equal(a.length, b.length);
  assert.equal(crc32(a), crc32(b));
  assert.notEqual(
    createHash('sha256').update(a).digest('hex'),
    createHash('sha256').update(b).digest('hex')
  );
  const path = exportFolder + upload(1, 'same.bin');
  const from: Files[] = [
    { [path]: a, 'One.html': page('One', '') },
    { [path]: b, 'Two.html': page('Two', '') },
  ];
  const together = await save('together.zip', bundle([1, 2], EXPORT, from));
  const apart = await Promise.all(
    [1, 2].map(async (n) =>
      fingerprintZip(await save(n + '.zip', bundle([n], EXPORT, from)))
    )
  );
  await t.test('inside one bundle', async () => {
    await assert.rejects(
      withArchive(together, root, limits, async () => {}),
      /Duplicate path across ZIP parts/
    );
  });
  await t.test('across bundles', async () => {
    await assert.rejects(
      withArchiveSet(apart, root, limits, async () => {}),
      /Duplicate path across ZIP parts/
    );
  });
});

test('a path in two parts is one file only when checked bytes agree', async (t) => {
  const { root, save } = await workspace(t);
  const name = exportFolder + upload(1, 'photo.png');
  const holding = (content: string, extra: string): Files => ({
    [name]: content,
    [exportFolder + extra + '.html']: page(extra, ''),
  });
  for (const [index, [second, message]] of (
    [
      ['a photo', undefined],
      ['b photo', /Duplicate path across ZIP parts/],
      ['a longer photo', /Duplicate path across ZIP parts/],
    ] as const
  ).entries()) {
    const from = [holding('a photo', 'One'), holding(second, 'Two')];
    const one = await save(index + '.zip', bundle([1, 2], EXPORT, from));
    const apart = await Promise.all(
      [1, 2].map(async (number) =>
        fingerprintZip(
          await save(`${index}-${number}.zip`, bundle([number], EXPORT, from))
        )
      )
    );
    for (const open of [
      () =>
        withArchive(one, root, limits, async (files, { repeated }) => [
          files.size,
          repeated.length,
        ]),
      () =>
        withArchiveSet(apart, root, limits, async (files, layout) => [
          files.size,
          layout.splitExports[0]!.repeatedFiles,
        ]),
    ]) {
      if (message) await assert.rejects(open(), message);
      else assert.deepEqual(await open(), [3, 1]);
    }
  }
  // One part never repeats itself, even with the same bytes.
  const twice = new Zip();
  twice.addFile('a.txt', Buffer.from('same'));
  twice.addFile('b.txt', Buffer.from('same'));
  const bytes = twice.toBuffer();
  for (let at = bytes.indexOf('b.txt'); at >= 0; at = bytes.indexOf('b.txt'))
    bytes.write('a', at);
  const envelope = new Zip();
  envelope.addFile(EXPORT + '-Part-1.zip', bytes);
  await assert.rejects(
    withArchive(
      await save('twice.zip', envelope.toBuffer()),
      root,
      limits,
      async () => {}
    ),
    /Duplicate path in ZIP/
  );
});

test('bundles join one another beside an independent export that stays apart', async (t) => {
  const { root, save } = await workspace(t);
  const separate = await save(
    'separate.zip',
    bundle([1], ELSEWHERE, [
      {
        // The same relative path as an image of the split export.
        [folder + `Other ${OTHER}.html`]: page(
          'Other',
          '<p>Other text</p><img src="Parent/photo.png">'
        ),
        [folder + 'Parent/photo.png']: 'an unrelated image',
      },
    ])
  );
  const sources = await Promise.all(
    [
      await save('one.zip', bundle([1, 2])),
      separate,
      await save('two.zip', bundle([3, 4])),
    ].map((path) => fingerprintZip(path))
  );
  const output = join(root, 'mixed');
  const { counts, plan } = await planned(output, (run) =>
    withArchiveSet(sources, output, limits, async (archive, layout) => {
      assert.equal(layout.whole, false);
      assert.equal(layout.splitExports.length, 2);
      const origins = new Set(
        [...archive.values()].map(({ origin }) => origin!.source)
      );
      assert.deepEqual(origins, new Set(sources.map(({ sha256 }) => sha256)));
      // An export of its own keeps the path #200 plans gave it.
      assert(
        archive.has(
          sourcePrefix(sources[1]!.sha256) + folder + `Other ${OTHER}.html`
        )
      );
      return run(archive, layout.whole);
    })
  );
  assert.deepEqual(counts.sourceConflicts, []);
  assert.deepEqual(counts.unresolvedParents, []);
  assert.deepEqual(counts.rowBodyDifferences, []);
  assert.equal(counts.attachments, 4);
  const at = (id: string) =>
    plan.nodes.find(
      ({ node, attributes: text }) =>
        text.includes(`"notion.id":"${id}"`) && !node!.includes('#')
    )!;
  assert.equal(at(CHILD).parent, at(PARENT).node);
  assert.equal(at(TASKS).parent, at(PARENT).node);
  assert.equal(at(ROW).parent, at(TASKS).node);
  assert.match(at(ROW).body.join(), /Row text/);
  const photos = plan.files.filter(({ path }) => path.endsWith('/photo.png'));
  const owners = new Map(photos.map(({ owner, size }) => [owner, size]));
  assert.equal(
    owners.get(at(PARENT).node),
    'an image away from its page'.length
  );
  assert.equal(owners.get(at(OTHER).node), 'an unrelated image'.length);
});

test('a part or a path that is present twice stops the set', async (t) => {
  const { root, save } = await workspace(t);
  const open = async (...contents: Buffer[]) => {
    const sources: FingerprintedZip[] = [];
    for (const [index, content] of contents.entries())
      sources.push(await fingerprintZip(await save(index + '.zip', content)));
    return withArchiveSet(sources, root, limits, async () => {});
  };
  await assert.rejects(
    open(bundle([1, 2]), bundle([2, 3])),
    /Part 2 .* twice, with matching size\/CRC metadata/
  );
  const altered = parts.with(1, { 'Changed.html': page('Changed', '') });
  await assert.rejects(
    open(bundle([1, 2]), bundle([2, 3], EXPORT, altered)),
    /Part 2 .* twice, with different size\/CRC metadata/
  );
  const repeated = parts.with(2, {
    [folder + `Parent ${PARENT}.html`]: page('Parent', 'Another version'),
  });
  await assert.rejects(
    open(bundle([1, 2]), bundle([3], EXPORT, repeated)),
    /Duplicate path across ZIP parts/
  );
  await assert.rejects(
    open(
      bundle([1, 2]),
      zipped({
        [EXPORT + '-Part-3.zip']: zipped(parts[2]!),
        'More.zip': zipped({ 'More.html': page('More', '') }),
      })
    ),
    /mixes parts of a split Notion export/
  );
});

test('a joined set applies, verifies and sends nothing the second time', async (t) => {
  const { root, save } = await workspace(t);
  const sources = await Promise.all(
    [
      await save('one.zip', bundle([1, 2])),
      await save('two.zip', bundle([3, 4])),
    ].map((path) => fingerprintZip(path))
  );
  const target = {
    apiUrl: 'http://localhost',
    workspaceId: 'workspace',
    userId: 'user',
    parentId: 'parent',
  };
  const saved = new Map<string, ReturnType<typeof attributes>>();
  const documents = new Map<string, YDoc>();
  const stored = new Map<string, Buffer>();
  let sent = 0;
  const parentOf = (attrs: ReturnType<typeof attributes>) =>
    'parentId' in attrs ? attrs.parentId : undefined;
  const client = {
    target,
    rateLimitWaits: 0,
    rateLimitWaitMs: 0,
    async mutate(mutations: Mutation[]) {
      for (const mutation of mutations) {
        sent++;
        if (mutation.type === 'node.create') {
          assert(!saved.has(mutation.data.nodeId));
          saved.set(
            mutation.data.nodeId,
            new YDoc(mutation.data.data).getObject()
          );
        }
        if (mutation.type === 'document.update') {
          const id = mutation.data.documentId;
          const doc = documents.get(id) ?? new YDoc();
          doc.applyUpdate(mutation.data.data);
          documents.set(id, doc);
        }
      }
      return mutations.map(({ id }) => ({ id, status: 200 }));
    },
    async upload({ id }: { id: string }, file: ArchiveFile) {
      sent++;
      assert(!stored.has(id));
      const chunks: Buffer[] = [];
      for await (const chunk of await file.stream()) chunks.push(chunk);
      stored.set(id, Buffer.concat(chunks));
      return {
        hash: createHash('sha256').update(stored.get(id)!).digest('hex'),
        verified: true,
      };
    },
    async download(id: string) {
      return new Response(new Uint8Array(stored.get(id)!)).body;
    },
    async snapshot(id: string) {
      const node = saved.get(id);
      const under = (types: string[]) =>
        [...saved]
          .filter(
            ([, attrs]) => parentOf(attrs) === id && types.includes(attrs.type)
          )
          .map(([child]) => ({ id: child }));
      return {
        kind: node?.type ?? 'page',
        name: node && 'name' in node ? node.name : 'Destination',
        content: documents.get(id)?.getObject(),
        nextOffset: null,
        files: under(['file']),
        children: under(['page', 'database', 'record']),
        fields: node?.type === 'database' ? node.fields : undefined,
        nameField: node?.type === 'database' ? node.nameField?.name : undefined,
        values: node?.type === 'record' ? node.fields : undefined,
      } as unknown as PageExportSnapshot;
    },
  } as unknown as Parameters<typeof applyPlan>[1];
  await withCheckpoint(root, (db) =>
    withArchiveSet(sources, root, limits, async (archive) => {
      const plan = await buildPlan(db, archive, 'Trial');
      await applyPlan(db, client, archive, 2, () => false);
      const verified = await verifyPlan(db, client, target, plan.rootId);
      assert.equal(verified.attachments, 3);
      assert.equal(verified.records, 1);
      assert.deepEqual([...stored.values()].map(String).sort(), [
        'an image away from its page',
        'an image away from its page',
        'an image beside its page',
      ]);
      const before = sent;
      assert.equal(await applyPlan(db, client, archive, 2, () => false), 0);
      assert.equal(sent, before);
    })
  );
});

const mock = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const stateFile = process.env.FIXTURE_LOG + '.state.json';
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { mutations:[], files:{} };
const persist = () => writeFileSync(stateFile, JSON.stringify(state));
const stored = new Map(Object.entries(state.files).map(([id, value]) => [id, Buffer.from(value, 'base64')]));
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(String(input)), method = options.method ?? 'GET', path = url.pathname;
  if (method !== 'GET') appendFileSync(process.env.FIXTURE_LOG, method + ' ' + path + '\\n');
  const json = (value, status = 200) => Response.json(value, { status });
  if (url.hostname === 'api.notion.com') {
    if (process.env.FIXTURE_REVOKED === '1') return json({}, 401);
    return json({ object: 'page', parent: { type: 'workspace', workspace: true } });
  }
  if (url.hostname !== '127.0.0.1') throw new Error('Unexpected host');
  if (path === '/config') return json({ name: 'Test', avatar: '', version: 'test', sha: 'test', pathPrefix: null });
  if (path.endsWith('/workspaces/ws/')) return json({ id: 'ws', user: { id: 'user' } });
  if (path.endsWith('/page-shares/parent')) return json({ canEdit: true });
  if (path.endsWith('/mutations/')) {
    const mutations = JSON.parse(String(options.body)).mutations;
    const known = new Set(state.mutations.map(({id}) => id));
    state.mutations.push(...mutations.filter(({id}) => !known.has(id))); persist();
    return json({ results: mutations.map(({ id }) => ({ id, status: 200 })) });
  }
  const exported = path.match(/\\/page-shares\\/([^/]+)\\/export/);
  if (exported) {
    const { YDoc } = await import(process.env.FIXTURE_CRDT_URL);
    const nodes = new Map(), docs = new Map();
    for (const mutation of state.mutations) {
      if (mutation.type === 'node.create') nodes.set(mutation.data.nodeId, new YDoc(mutation.data.data).getObject());
      if (mutation.type === 'document.update') {
        const id = mutation.data.documentId, doc = docs.get(id) ?? new YDoc();
        doc.applyUpdate(mutation.data.data); docs.set(id, doc);
      }
    }
    const id = exported[1], node = nodes.get(id);
    const under = types => [...nodes].filter(([,attrs]) => attrs.parentId === id && types.includes(attrs.type)).map(([id]) => ({ id }));
    return json({kind:node?.type ?? 'page', name:node?.name ?? 'Destination', content:docs.get(id)?.getObject(), nextOffset:null, files:under(['file']), children:under(['page','database','record']), fields:node?.fields, nameField:node?.nameField?.name, values:node?.fields});
  }
  const file = path.match(/\\/files\\/([^/]+)/)?.[1];
  if (file && method === 'POST') return new Response(null, { status: 201, headers: { location: path + '/upload' } });
  if (file && method === 'PATCH') {
    stored.set(file, Buffer.from(options.body));
    state.files[file] = stored.get(file).toString('base64'); persist();
    return new Response(null, { status: 204, headers: { 'upload-offset': String(stored.get(file).length) } });
  }
  if (file && stored.has(file)) return new Response(stored.get(file));
  throw new Error('Unexpected request: ' + method + ' ' + path);
};`;

async function command(t: TestContext) {
  const { root, save } = await workspace(t);
  const log = join(root, 'writes.log');
  await writeFile(log, '');
  const target = {
    apiUrl: 'http://127.0.0.1:1',
    workspaceId: 'ws',
    userId: 'user',
    parentId: 'parent',
  };
  const configure = async (name: string, config: object) => {
    const path = join(root, name + '.json');
    await writeFile(
      path,
      JSON.stringify({ output: join(root, name), target, ...config })
    );
    return path;
  };
  const cli = async (args: string[], revoked = false) => {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        '--import',
        'data:text/javascript,' + encodeURIComponent(mock),
        '--import',
        'tsx',
        fileURLToPath(new URL('./cli.ts', import.meta.url)),
        ...args,
      ],
      {
        env: {
          ...process.env,
          FIXTURE_LOG: log,
          FIXTURE_REVOKED: revoked ? '1' : '0',
          FIXTURE_CRDT_URL: new URL(
            '../../packages/crdt/src/index.ts',
            import.meta.url
          ).href,
          NOTION_TOKEN: 'synthetic',
          TSUZUNOWA_MIGRATION_TOKEN: 'synthetic',
        },
      }
    );
    return { ...JSON.parse(stdout), stderr };
  };
  const report = async (name: string) =>
    JSON.parse(
      await readFile(join(root, name, 'migration-report.plan.json'), 'utf8')
    );
  return { root, save, log, target, configure, cli, report };
}

test(
  'nested numbered wrappers apply once and ambiguous parts leave no planning binding',
  { timeout: 120_000 },
  async (t) => {
    const { root, save, log, configure, cli } = await command(t);
    const leaf = zipped({
      [`Page ${PARENT}.html`]: page('Page', '<p>nested wrapper marker</p>'),
    });
    const nested = zipped({
      [EXPORT + '-Part-1.zip']: zipped({ [ELSEWHERE + '-Part-1.zip']: leaf }),
    });
    const source = await save(
      'source.zip',
      zipped({ [EXPORT + '-Part-1.zip']: zipped({ 'unknown.zip': leaf }) })
    );
    const config = await configure('nested', { zip: source });
    await assert.rejects(
      cli(['plan', config, '--harvest']),
      /Ambiguous ZIP-only part/
    );
    await withCheckpoint(join(root, 'nested'), async (db) => {
      for (const key of [
        'binding',
        'destination',
        'pendingHarvestPlan',
        'unverifiedZipPlan',
      ])
        assert.equal(meta(db, key), undefined);
      assert.equal(db.prepare('SELECT count(*) AS n FROM nodes').get()!.n, 0);
    });
    assert.equal(await readFile(log, 'utf8'), '');
    await writeFile(
      source,
      zipped({
        [EXPORT + '-Part-1.zip']: zipped({
          [ELSEWHERE + '-Part-1.zip']: leaf,
          [exportFolder + upload(1, 'photo.txt')]: 'mixed upload',
        }),
      })
    );
    await assert.rejects(
      cli(['plan', config, '--harvest']),
      /Mixed numbered ZIP wrapper/
    );
    await withCheckpoint(join(root, 'nested'), async (db) => {
      for (const key of [
        'binding',
        'destination',
        'pendingHarvestPlan',
        'unverifiedZipPlan',
      ])
        assert.equal(meta(db, key), undefined);
    });
    await writeFile(source, nested);
    assert.equal((await cli(['plan', config, '--harvest'])).pages, 1);
    await cli(['apply', config]);
    assert.equal((await cli(['verify', config])).pages, 2); // import container + page
    const before = await readFile(log, 'utf8');
    assert.equal((await cli(['apply', config])).operations, 0);
    assert.equal(await readFile(log, 'utf8'), before);
  }
);

test(
  'CRC-matching byte conflicts stop before bindings and corrected sources reuse the same output',
  { timeout: 120_000 },
  async (t) => {
    const { root, save, log, configure, cli } = await command(t);
    const a = Buffer.from('8c418704ae2e8cd0', 'hex'),
      b = Buffer.from('2e72406813c87cd1', 'hex');
    const path = exportFolder + upload(1, 'data.bin');
    const part = (name: string, id: string, value: Buffer): Files => ({
      [path]: value,
      [`${name} ${id}.html`]: page(name, `<a download href="${path}">data</a>`),
    });
    const from = [part('One', PARENT, a), part('Two', CHILD, b)];
    const zips = [
      await save('one.zip', bundle([1], EXPORT, from)),
      await save('two.zip', bundle([2], EXPORT, from)),
    ];
    const config = await configure('crc-conflict', { zips });
    await assert.rejects(
      cli(['plan', config, '--harvest']),
      /Duplicate path across ZIP parts/
    );
    await withCheckpoint(join(root, 'crc-conflict'), async (db) => {
      for (const key of ['binding', 'destination', 'pendingHarvestPlan'])
        assert.equal(meta(db, key), undefined);
      assert.equal(db.prepare('SELECT count(*) AS n FROM nodes').get()!.n, 0);
    });
    assert.equal(await readFile(log, 'utf8'), '');
    await writeFile(
      zips[1]!,
      bundle([2], EXPORT, [from[0]!, part('Two', CHILD, a)])
    );
    const plan = await cli(['plan', config, '--harvest']);
    assert.equal(plan.pages, 2);
    assert.equal(plan.attachments, 2);
    await cli(['apply', config]);
    const verified = await cli(['verify', config]);
    assert.equal(verified.attachments, 2);
    assert.equal(verified.attachmentsReadBack, 0);
    assert.match(verified.stderr, /pages 0\/\d+ /);
    await withCheckpoint(join(root, 'crc-conflict'), async (db) => {
      assert.deepEqual(
        (meta(db, 'verification') as { attachments: number }).attachments,
        2
      );
      putMeta(db, 'verify-started', {
        at: '2026-01-02T03:04:05.000Z',
        edited: false,
        added: false,
      });
    });
    const full = await cli(['verify', config, '--check-attachments']);
    assert.equal(full.attachmentsReadBack, 2);
    assert.equal(full.checkedSince, '2026-01-02T03:04:05.000Z');
    assert.match(
      full.stderr,
      /Continuing the unfinished verification from 2026-01-02/
    );
    const saved = JSON.parse(
      await readFile(
        join(root, 'crc-conflict', 'migration-report.verify.json'),
        'utf8'
      )
    );
    assert.deepEqual(saved.attachmentVerification, {
      present: 2,
      contentsReadBack: 2,
    });
    assert.equal(saved.checkedSince, full.checkedSince);
    const again = await cli([
      'verify',
      config,
      '--from-start',
      '--destination-in-use',
    ]);
    assert.equal(again.attachmentsReadBack, 0);
    await assert.rejects(
      cli(['verify', config, '--allow-edited-bodies', '--destination-in-use']),
      /Usage:/
    );
    const before = await readFile(log, 'utf8');
    assert.equal((await cli(['apply', config])).operations, 0);
    assert.equal(await readFile(log, 'utf8'), before);
  }
);

test(
  'uploaded HTML CSV and ZIP roundtrip as files and unassigned uploads stay reported',
  { timeout: 120_000 },
  async (t) => {
    const { root, save, log, configure, cli, report } = await command(t);
    const zips = [
      await save('one.zip', bundle([1, 2], EXPORT, collected)),
      await save('two.zip', bundle([3, 4], EXPORT, collected)),
    ];
    const config = await configure('uploads-roundtrip', { zips });
    const plan = await cli(['plan', config]);
    assert.equal(plan.pages, 4);
    assert.equal(plan.records, 1);
    assert.equal(plan.attachments, 7);
    assert.equal(plan.unassignedExportAttachments, 3);
    assert.equal(
      (await report('uploads-roundtrip')).differenceCounts[
        'export-attachment-unassigned'
      ],
      3
    );
    await cli(['apply', config]);
    const verified = await cli(['verify', config]);
    assert.equal(verified.attachments, 7);
    const reportAfter = JSON.parse(
      await readFile(
        join(root, 'uploads-roundtrip', 'migration-report.verify.json'),
        'utf8'
      )
    );
    assert.equal(
      reportAfter.differenceCounts['export-attachment-unassigned'],
      3
    );
    const remote = JSON.parse(await readFile(log + '.state.json', 'utf8'));
    const hash = (value: Buffer) =>
      createHash('sha256').update(value).digest('hex');
    const expected = [
      'photo.png',
      'photo.png',
      'saved page.html',
      'numbers.csv',
      'pack.zip',
      'everywhere.png',
      'across.png',
    ]
      .map((name) => {
        const value = Object.entries(uploads).find(([path]) =>
          path.endsWith('/' + name)
        )![1];
        return hash(Buffer.from(value as string));
      })
      .sort();
    assert.deepEqual(
      Object.values(remote.files)
        .map((value) => hash(Buffer.from(value as string, 'base64')))
        .sort(),
      expected
    );
    const before = await readFile(log, 'utf8');
    assert.equal((await cli(['apply', config])).operations, 0);
    assert.equal(await readFile(log, 'utf8'), before);
  }
);

test(
  'legacy unpacked ZIP-upload checkpoints resume their original IDs while new plans keep bytes packed',
  { timeout: 120_000 },
  async (t) => {
    const { root, save, log, target, configure, cli } = await command(t);
    const packed = zipped({
      'Inside.html': page('Inside', '<p>inside bytes</p>'),
    });
    const zipPath = exportFolder + upload(1, 'pack.zip');
    const from: Files[] = [
      {
        [exportFolder + `Page ${PARENT}.html`]: page(
          'Page',
          `<a download href="${upload(1, 'pack.zip')}">Pack</a>`
        ),
      },
      { [zipPath]: packed },
    ];
    const zip = await save('source.zip', bundle([1, 2], EXPORT, from));
    const fresh = await configure('packed', { zip });
    const freshPlan = await cli(['plan', fresh]);
    assert.equal(freshPlan.pages, 1);
    assert.equal(freshPlan.attachments, 1);
    let binding: Record<string, unknown> | undefined;
    await withCheckpoint(join(root, 'packed'), async (db) => {
      binding = meta(db, 'binding');
    });
    const { keepsZipAttachments, ...legacyBinding } = binding!;
    assert.equal(keepsZipAttachments, true);
    const output = join(root, 'legacy-unpacked');
    await mkdir(output);
    let oldNodes: unknown;
    await withCheckpoint(output, (db) =>
      withArchive(
        zip,
        output,
        limits,
        async (archive) => {
          putMeta(db, 'binding', legacyBinding);
          const summary = await buildPlan(db, archive, 'Notion import');
          assert.equal(summary.pages, 2);
          assert.equal(summary.attachments, 0);
          const partial = {
            target,
            mutate: async (mutations: Mutation[]) => {
              await writeFile(
                log + '.state.json',
                JSON.stringify({ mutations, files: {} })
              );
              return mutations.map(({ id }) => ({ id, status: 200 }));
            },
          } as unknown as Parameters<typeof applyPlan>[1];
          assert.equal(
            await applyPlan(db, partial, archive, 1, () => false, 1),
            1
          );
          oldNodes = db.prepare('SELECT id,path FROM nodes ORDER BY id').all();
        },
        undefined,
        undefined,
        true
      )
    );
    const old = await configure('legacy-unpacked', { zip });
    assert.equal((await cli(['apply', old])).phase, 'applied');
    await cli(['verify', old]);
    await withCheckpoint(output, async (db) => {
      assert.deepEqual(
        db.prepare('SELECT id,path FROM nodes ORDER BY id').all(),
        oldNodes
      );
      assert.equal(
        meta<Record<string, unknown>>(db, 'binding')!.keepsZipAttachments,
        undefined
      );
    });
    await cli(['apply', fresh]);
    await cli(['verify', fresh]);
    const remote = JSON.parse(await readFile(log + '.state.json', 'utf8'));
    assert.equal(Object.keys(remote.files).length, 1);
    assert.deepEqual(
      Buffer.from(Object.values(remote.files)[0] as string, 'base64'),
      packed
    );
    const before = await readFile(log, 'utf8');
    assert.equal((await cli(['apply', old])).operations, 0);
    assert.equal((await cli(['apply', fresh])).operations, 0);
    assert.equal(await readFile(log, 'utf8'), before);
  }
);

test(
  'the CLI refuses a visible gap, and says that a missing tail is not visible',
  { timeout: 240_000 },
  async (t) => {
    const { save, configure, cli, report } = await command(t);
    const one = await save('one.zip', bundle([1, 2]));
    const two = await save('two.zip', bundle([3, 4]));
    const codes = async (name: string) =>
      Object.keys((await report(name)).differenceCounts);
    await Promise.all([
      // Only the later bundle, by either setting.
      (async () => {
        const config = await configure('later-zips', { zips: [two] });
        await assert.rejects(cli(['plan', config]), /missing part 1-2 /);
      })(),
      (async () => {
        const config = await configure('later-zip', { zip: two });
        await assert.rejects(cli(['plan', config]), /missing part 1-2 /);
      })(),
      // The gap is out of sight until the outer envelope is unpacked.
      (async () => {
        const zip = await save(
          'wrapped.zip',
          zipped({ 'x.zip': bundle([1]), 'y.zip': bundle([3]) })
        );
        const config = await configure('wrapped', { zip });
        await assert.rejects(cli(['plan', config]), /missing part 2 /);
      })(),
      (async () => {
        const config = await configure('allowed', {
          zips: [two],
          allowMissingParts: true,
        });
        const plan = await cli(['plan', config]);
        assert.deepEqual(plan.splitExports[0].missing, [1, 2]);
        assert.equal(plan.sourceComplete, false);
        const receipt = await report('allowed');
        assert.equal(receipt.status, 'incomplete');
        assert.equal(receipt.integrity.verified, false);
        assert.equal(receipt.integrity.archiveChecksVerified, true);
        const found = await codes('allowed');
        assert(found.includes('export-parts-missing'));
        assert(found.includes('export-last-part-unconfirmed'));
      })(),
      // The first bundle alone has no gap to see.
      ...(['zip', 'zips'] as const).map(async (setting) => {
        const name = 'first-' + setting;
        const config = await configure(name, {
          [setting]: setting === 'zip' ? one : [one],
        });
        const plan = await cli(['plan', config]);
        assert.deepEqual(plan.splitExports[0].parts, [1, 2]);
        assert.equal(plan.splitExports[0].totalKnown, false);
        const found = await codes(name);
        assert(found.includes('export-last-part-unconfirmed'));
        assert(!found.includes('export-parts-missing'));
      }),
      // Files repeated between parts are counted.
      (async () => {
        const zip = await save(
          'repeats.zip',
          bundle([1, 2], EXPORT, collected)
        );
        await cli(['plan', await configure('repeats', { zip })]);
        const { differenceCounts, differences } = await report('repeats');
        assert.equal(differenceCounts['export-files-repeated'], 1);
        assert.match(
          differences.find(
            ({ code }: { code: string }) => code === 'export-files-repeated'
          ).message,
          /SHA-256/
        );
      })(),
      // A numbered ExportBlock also cannot prove that the final download exists.
      (async () => {
        const zip = await save('small.zip', bundle([1], ELSEWHERE));
        await cli(['plan', await configure('small', { zip })]);
        assert((await codes('small')).includes('export-last-part-unconfirmed'));
      })(),
    ]);
  }
);

test(
  'the CLI resumes harvest over bundles, reuses cached parts and applies once',
  { timeout: 240_000 },
  async (t) => {
    const { root, save, log, configure, cli, report } = await command(t);
    const zips = [
      await save('one.zip', bundle([1, 2])),
      await save('two.zip', bundle([3, 4])),
    ];
    const zipCache = join(root, 'cache');
    const config = await configure('run', { zips, zipCache });
    await assert.rejects(
      cli(['plan', config, '--harvest'], true),
      /Notion returned 401/
    );
    assert.equal((await cli(['status', config])).pendingHarvestPlan, true);
    const plan = await cli(['plan', config, '--harvest']);
    assert.equal(plan.attachments, 3);
    assert.equal(plan.records, 1);
    assert.deepEqual(plan.unresolvedParents, []);
    assert.equal(plan.sourceSetSha256, plan.zipSha256);
    assert.equal(plan.archives.length, 2);
    const saved = await report('run');
    assert.deepEqual(saved.source.splitExports, plan.splitExports);

    // Another output directory finds the parts the first one unpacked.
    const again = await cli([
      'plan',
      await configure('preview', { zips, zipCache }),
      '--reuse-zip-checks',
    ]);
    assert.equal(again.reusedChecks.parts, 4);
    assert.equal(again.sourceSetSha256, plan.sourceSetSha256);
    assert.equal(again.attachments, 3);

    // The order of the setting is not part of the plan.
    await configure('run', { zips: [...zips].reverse(), zipCache });
    assert.equal((await cli(['plan', config])).rootId, plan.rootId);
    const paused = await cli(['apply', config, '--max-operations=2']);
    assert.equal(paused.phase, 'paused');
    assert.equal((await cli(['apply', config])).phase, 'applied');
    const writes = await readFile(log, 'utf8');
    assert.equal(writes.match(/^PATCH /gm)!.length, 3);
    assert.equal((await cli(['apply', config])).operations, 0);
    assert.equal(await readFile(log, 'utf8'), writes);
    const verified = await cli(['verify', config]);
    assert.equal(verified.phase, 'incomplete');
    assert.equal(verified.sourceComplete, false);
    assert.equal(verified.attachments, 3);
    const readback = JSON.parse(
      await readFile(join(root, 'run', 'migration-report.verify.json'), 'utf8')
    );
    assert.equal(readback.status, 'incomplete');
    assert.equal(readback.integrity.verified, false);
    assert.equal(readback.integrity.archiveChecksVerified, true);
    assert(readback.differenceCounts['export-last-part-unconfirmed']);

    await writeFile(zips[1]!, bundle([3]));
    await assert.rejects(cli(['apply', config]), /ZIP changed since planning/);
  }
);

test(
  'a plan made before bundles were joined still resumes with its own paths',
  { timeout: 240_000 },
  async (t) => {
    const { root, save, log, target, configure, cli } = await command(t);
    const zips = [
      await save('one.zip', bundle([1, 2])),
      await save('two.zip', bundle([3, 4])),
    ];
    await cli(['plan', await configure('now', { zips })]);
    type Binding = Record<string, unknown> & { archives: { path: string }[] };
    let binding: Binding | undefined;
    await withCheckpoint(join(root, 'now'), async (db) => {
      binding = meta<Binding>(db, 'binding');
    });
    const { joinsSplitExports, ...earlier } = binding!;
    assert.equal(joinsSplitExports, true);
    const sources = await Promise.all(
      earlier.archives.map(({ path }) => fingerprintZip(path))
    );
    const start = async (
      name: string,
      mode: 'pending' | 'fresh' | 'partial' | 'ack-lost'
    ) => {
      const output = join(root, name);
      await mkdir(output);
      await withCheckpoint(output, (db) =>
        withArchiveSet(
          sources,
          output,
          limits,
          async (archive, { whole }) => {
            assert.equal(whole, false);
            putMeta(db, 'binding', earlier);
            if (mode === 'pending')
              return putMeta(db, 'pendingHarvestPlan', true);
            await buildPlan(
              db,
              archive,
              'Notion import',
              undefined,
              undefined,
              false,
              undefined,
              await buildSourceUnion(archive)
            );
            if (mode === 'partial' || mode === 'ack-lost') {
              const partialClient = {
                target,
                mutate: async (mutations: Mutation[]) => {
                  if (mode === 'ack-lost') {
                    const file = log + '.state.json';
                    const remote = JSON.parse(await readFile(file, 'utf8'));
                    remote.mutations.push(...mutations);
                    await writeFile(file, JSON.stringify(remote));
                    throw new Error(
                      'Remote create succeeded; acknowledgment lost.'
                    );
                  }
                  return mutations.map(({ id }) => ({ id, status: 200 }));
                },
              } as unknown as Parameters<typeof applyPlan>[1];
              // Actually apply one operation in the legacy namespace, not just a fabricated marker.
              if (mode === 'ack-lost') {
                await assert.rejects(
                  applyPlan(db, partialClient, archive, 1, () => false, 1),
                  /acknowledgment lost/
                );
                assert(meta(db, 'destination'));
                assert.equal(hasMigrationWrites(db), false);
              } else
                assert.equal(
                  await applyPlan(
                    db,
                    partialClient,
                    archive,
                    1,
                    () => false,
                    1
                  ),
                  1
                );
            }
          },
          undefined,
          true
        )
      );
      return configure(name, { zips });
    };
    const fresh = await start('unapplied', 'fresh');
    await assert.rejects(
      cli(['apply', fresh]),
      /unapplied checkpoint.*new empty output directory/
    );
    assert.equal(await readFile(log, 'utf8'), '');
    const held = JSON.parse(
      await readFile(
        join(root, 'unapplied', 'migration-report.apply.json'),
        'utf8'
      )
    );
    assert.equal(held.status, 'incomplete');
    assert(held.differenceCounts['export-legacy-separated']);
    const before = await start('before', 'partial');
    let original: unknown;
    await withCheckpoint(join(root, 'before'), async (db) => {
      original = db.prepare('SELECT id,path FROM nodes ORDER BY id').all();
    });
    const applied = await cli(['apply', before]);
    assert.equal(applied.phase, 'applied');
    assert.equal(applied.sourceComplete, false);
    assert.equal(applied.legacySeparated, true);
    assert.match(applied.stderr, /reads the bundles of one export separately/);
    await withCheckpoint(join(root, 'before'), async (db) => {
      assert.deepEqual(
        db.prepare('SELECT id,path FROM nodes ORDER BY id').all(),
        original
      );
    });
    assert.equal((await cli(['apply', before])).operations, 0);
    const receipt = JSON.parse(
      await readFile(
        join(root, 'before', 'migration-report.apply.json'),
        'utf8'
      )
    );
    assert.equal(receipt.integrity.verified, false);
    assert(receipt.differenceCounts['export-legacy-separated']);
    assert.equal((await cli(['status', before])).legacySeparated, true);
    const lost = await start('ack-lost', 'ack-lost');
    let lostIds: unknown;
    await withCheckpoint(join(root, 'ack-lost'), async (db) => {
      lostIds = db.prepare('SELECT id,path FROM nodes ORDER BY id').all();
    });
    const remoteBefore = JSON.parse(
      await readFile(log + '.state.json', 'utf8')
    );
    const committed = remoteBefore.mutations.at(-1) as Extract<
      Mutation,
      { type: 'node.create' }
    >;
    assert.equal((await cli(['apply', lost])).phase, 'applied');
    await withCheckpoint(join(root, 'ack-lost'), async (db) => {
      assert.deepEqual(
        db.prepare('SELECT id,path FROM nodes ORDER BY id').all(),
        lostIds
      );
    });
    const remoteAfter = JSON.parse(await readFile(log + '.state.json', 'utf8'));
    assert.equal(
      remoteAfter.mutations.filter(
        (mutation: Mutation) => mutation.id === committed.id
      ).length,
      1
    );
    assert.equal((await cli(['apply', lost])).operations, 0);
    // Nothing has been written from an unfinished one, so it starts over.
    await assert.rejects(
      cli(['plan', await start('unfinished', 'pending'), '--harvest']),
      /new empty output directory/
    );
    const unchecked = await start('unchecked', 'fresh');
    assert.equal(
      (await cli(['status', unchecked])).legacyLayoutUnchecked,
      true
    );
  }
);

test(
  'legacy single ZIP readback retains unchecked source status until the archive is inventoried',
  { timeout: 120_000 },
  async (t) => {
    const { root, save, configure, cli, log } = await command(t);
    for (const numbered of [false, true]) {
      const name = numbered ? 'legacy-numbered' : 'legacy-ordinary';
      const zip = await save(
        name + '.zip',
        numbered
          ? bundle([1, 2])
          : zipped({ [`Page ${PARENT}.html`]: page('Page', '<p>body</p>') })
      );
      const config = await configure(name, { zip });
      await cli(['plan', config]);
      await cli(['apply', config]);
      await withCheckpoint(join(root, name), async (db) => {
        db.exec(
          "DELETE FROM meta WHERE name IN ('export-layout-checked','split-exports')"
        );
      });
      const verification = await cli(['verify', config]);
      assert.equal(verification.phase, 'incomplete');
      assert.equal(verification.legacyLayoutUnchecked, true);
      assert.equal((await cli(['status', config])).sourceComplete, false);
      const receipt = JSON.parse(
        await readFile(join(root, name, 'migration-report.verify.json'), 'utf8')
      );
      assert(receipt.differenceCounts['export-legacy-layout-unchecked']);
      assert.equal(receipt.integrity.verified, false);
      const writes = await readFile(log, 'utf8');
      assert.equal((await cli(['apply', config])).operations, 0);
      assert.equal(await readFile(log, 'utf8'), writes);
      const checked = await cli(['verify', config]);
      assert.equal(checked.phase, numbered ? 'incomplete' : 'verified');
      assert.equal(checked.legacyLayoutUnchecked, undefined);
    }
  }
);

test('part preflight bounds ignored directory entries and shares its budget across ZIPs', async (t) => {
  const { root, save } = await workspace(t);
  const ignored = await save(
    'ignored.zip',
    zipped({ '.a': '', '.b': '', '.c': '' })
  );
  await assert.rejects(listedParts(ignored, { remaining: 2 }), /entry limit/);
  const one = await save('one.zip', bundle([1]));
  const two = await save('two.zip', bundle([2]));
  const budget = { remaining: 1 };
  assert.equal((await listedParts(one, budget))?.length, 1);
  await assert.rejects(listedParts(two, budget), /entry limit/);
  await assert.rejects(
    withArchive(ignored, root, { ...limits, maxEntries: 2 }, async () => {}),
    /entry or expanded-byte limit/
  );
});

test(
  'invalid archive layouts do not pin planning inputs or leave preview/harvest holds',
  { timeout: 180_000 },
  async (t) => {
    const { root, save, configure, cli } = await command(t);
    const gap = zipped({ 'x.zip': bundle([1]), 'y.zip': bundle([3]) });
    const duplicate = zipped({
      'x.zip': bundle([1]),
      'y.zip': bundle([1], EXPORT, [{ 'extra.txt': 'different bytes' }]),
    });
    for (const [name, bad, flags] of [
      ['harvest-gap', gap, ['--harvest']],
      ['harvest-duplicate', duplicate, ['--harvest']],
      ['preview-gap', gap, ['--reuse-zip-checks']],
    ] as const) {
      await t.test(name, async () => {
        const zip = await save(name + '.zip', bad);
        const config = await configure(name, { zip });
        await assert.rejects(
          cli(['plan', config, ...flags]),
          /missing part 2|present twice/
        );
        await withCheckpoint(join(root, name), async (db) => {
          for (const key of [
            'binding',
            'destination',
            'pendingHarvestPlan',
            'unverifiedZipPlan',
            'unverifiedChecks',
          ])
            assert.equal(
              meta(db, key),
              undefined,
              key + ' must not be committed for an invalid archive'
            );
          assert.equal(
            db.prepare('SELECT count(*) AS n FROM nodes').get()!.n,
            0
          );
        });
        // Fix the bytes at the same source path and keep the same output.
        await writeFile(zip, bundle([1, 2, 3, 4]));
        const plan = await cli([
          'plan',
          config,
          ...(name.startsWith('harvest') ? ['--harvest'] : []),
        ]);
        assert.equal(plan.records, 1);
        assert.equal(plan.attachments, 3);
        assert.equal((await cli(['apply', config])).phase, 'applied');
        assert.equal((await cli(['apply', config])).operations, 0);
      });
    }
  }
);

test(
  'ordinary ZIP verification stays complete; intentionally missing parts stay incomplete',
  { timeout: 120_000 },
  async (t) => {
    const { root, save, configure, cli, log } = await command(t);
    const plain = await save(
      'plain.zip',
      zipped({ [`Plain ${PARENT}.html`]: page('Plain', '<p>ordinary</p>') })
    );
    const config = await configure('plain', { zip: plain });
    await cli(['plan', config]);
    await cli(['apply', config]);
    assert.equal((await cli(['verify', config])).phase, 'verified');
    const ordinary = JSON.parse(
      await readFile(
        join(root, 'plain', 'migration-report.verify.json'),
        'utf8'
      )
    );
    assert.equal(ordinary.integrity.verified, true);
    assert.equal(ordinary.source.sourceComplete, undefined);
    const later = await save('later.zip', bundle([3, 4]));
    const subset = await configure('subset', {
      zip: later,
      allowMissingParts: true,
    });
    await cli(['plan', subset]);
    const before = await readFile(log, 'utf8');
    await configure('subset', { zip: later, allowMissingParts: false });
    await assert.rejects(cli(['apply', subset]), /missing part 1-2/);
    assert.equal(await readFile(log, 'utf8'), before);
    await configure('subset', { zip: later, allowMissingParts: true });
    await cli(['apply', subset]);
    assert.equal((await cli(['verify', subset])).phase, 'incomplete');
    const receipt = JSON.parse(
      await readFile(
        join(root, 'subset', 'migration-report.verify.json'),
        'utf8'
      )
    );
    assert(receipt.differenceCounts['export-parts-missing']);
    assert.equal(receipt.integrity.sourceComplete, false);
  }
);
