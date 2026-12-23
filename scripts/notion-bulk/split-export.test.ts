import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import Zip from 'adm-zip';

import type { Mutation, PageExportSnapshot } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import {
  fingerprintZip,
  withArchive,
  type ArchiveFile,
  type FingerprintedZip,
} from './archive';
import { sourcePrefix, withArchiveSet } from './archive-set';
import {
  attributes,
  meta,
  putMeta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan } from './plan';
import { buildSourceUnion } from './source-union';
import { exportPart, partRanges, splitExports } from './split-export';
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
  );
  for (const name of [
    'Export-x-Part-1.zip',
    'Holiday-Part-1.zip',
    EXPORT + '.zip',
    EXPORT + '-Part-1.zip.html',
  ])
    assert.equal(exportPart(name, entry), undefined);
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

test('a path in two parts is one file only when size and CRC-32 agree', async (t) => {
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
    /Part 2 .* twice, with the same contents/
  );
  const altered = parts.with(1, { 'Changed.html': page('Changed', '') });
  await assert.rejects(
    open(bundle([1, 2]), bundle([2, 3], EXPORT, altered)),
    /Part 2 .* twice, with different contents/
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

const mock = `import { appendFileSync } from 'node:fs';
const stored = new Map();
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
  if (path.endsWith('/mutations/')) return json({ results: JSON.parse(String(options.body)).mutations.map(({ id }) => ({ id, status: 200 })) });
  const file = path.match(/\\/files\\/([^/]+)/)?.[1];
  if (file && method === 'POST') return new Response(null, { status: 201, headers: { location: path + '/upload' } });
  if (file && method === 'PATCH') {
    stored.set(file, Buffer.from(options.body));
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
  return { root, save, log, configure, cli, report };
}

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
        const { differenceCounts } = await report('repeats');
        assert.equal(differenceCounts['export-files-repeated'], 1);
      })(),
      // An ordinary small export raises no such question.
      (async () => {
        const zip = await save('small.zip', bundle([1], ELSEWHERE));
        await cli(['plan', await configure('small', { zip })]);
        assert(
          !(await codes('small')).includes('export-last-part-unconfirmed')
        );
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

    await writeFile(zips[1]!, bundle([3]));
    await assert.rejects(cli(['apply', config]), /ZIP changed since planning/);
  }
);

test(
  'a plan made before bundles were joined still resumes with its own paths',
  { timeout: 240_000 },
  async (t) => {
    const { root, save, configure, cli } = await command(t);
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
    const { readsSplitExports, ...earlier } = binding!;
    assert.equal(readsSplitExports, true);
    const sources = await Promise.all(
      earlier.archives.map(({ path }) => fingerprintZip(path))
    );
    const start = async (name: string, pending: boolean) => {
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
            if (pending) return putMeta(db, 'pendingHarvestPlan', true);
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
          },
          undefined,
          true
        )
      );
      return configure(name, { zips });
    };
    const applied = await cli(['apply', await start('before', false)]);
    assert.equal(applied.phase, 'applied');
    assert.match(applied.stderr, /reads the bundles of one export separately/);
    // Nothing has been written from an unfinished one, so it starts over.
    await assert.rejects(
      cli(['plan', await start('unfinished', true), '--harvest']),
      /new empty output directory/
    );
  }
);
