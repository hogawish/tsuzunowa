import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import {
  richTextContentSchema,
  type Block,
  Mutation,
  PageExportSnapshot,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { withArchive } from './archive';
import {
  attributes,
  bodyMutations,
  meta,
  putMeta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import {
  bindDestination,
  DESTINATION_LINK_ATTRIBUTE,
  PLACEHOLDER_PARENT_ID,
  plannedHref,
} from './destination';
import { planDocument } from './document-updates';
import { buildPlan } from './plan';
import {
  applyPlan,
  HttpError,
  verifyPlan,
  verificationReport,
} from './transfer';
import { writeMigrationReport } from '../../.claude/skills/notion-to-tsuzunowa/migration-report.mjs';

const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };
const page = (body: string) => '<div class="page-body">' + body + '</div>';
const targetA = {
  apiUrl: 'http://localhost',
  workspaceId: '01maa1wzkrgw4acxecbna9bk2nwc',
  userId: 'user-a',
  parentId: 'parent-a',
};
const targetB = {
  ...targetA,
  workspaceId: 'otherworkspace',
  parentId: 'parent-b',
};
const literal = plannedHref('01maa1wzkrgw4acxecbna9bk2npg');

function readBody(db: Parameters<typeof bodyMutations>[0], id: string) {
  const doc = new YDoc([...bodyMutations(db, id)].map(({ data }) => data.data));
  return richTextContentSchema.parse(doc.getObject());
}

function hrefs(content: ReturnType<typeof readBody>) {
  return Object.values(content.blocks)
    .flatMap((block) => block.content ?? [])
    .flatMap((leaf) => leaf.marks ?? [])
    .map((mark) => String(mark.attrs?.href ?? ''))
    .filter(Boolean)
    .sort();
}

test('a copied plan binds to two destinations once, preserving text and external links', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-destination-'));
  try {
    const zip = new Zip();
    zip.addFile('Top/Tasks.csv', Buffer.from('Name,State\nTask,Ready\n'));
    zip.addFile('Top.html', Buffer.from(page('<p>Top</p>')));
    zip.addFile(
      'Top/A.html',
      Buffer.from(
        page('<p>Go to <a href="B.html">B</a></p><p>' + literal + '</p>')
      )
    );
    zip.addFile(
      'Top/B.html',
      Buffer.from(page('<p>Return to <a href="A.html">A</a></p>'))
    );
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    const original = join(temporary, 'original');
    const copy = join(temporary, 'copy');

    await withCheckpoint(original, (db) =>
      withArchive(path, original, limits, async (archive) => {
        const summary = await buildPlan(db, archive, 'Migration');
        const root = db
          .prepare('SELECT * FROM nodes WHERE id=?')
          .get(summary.rootId) as PlannedNode;
        assert.equal(attributes(root).parentId, PLACEHOLDER_PARENT_ID);
        putMeta(db, 'binding', { selection: { target: targetA } });
      })
    );
    await mkdir(copy);
    await copyFile(
      join(original, 'migration.sqlite'),
      join(copy, 'migration.sqlite')
    );

    for (const [directory, target] of [
      [original, targetA],
      [copy, targetB],
    ] as const) {
      await withCheckpoint(directory, async (db) => {
        const row = (path: string) =>
          db
            .prepare('SELECT * FROM nodes WHERE path=?')
            .get(path) as PlannedNode;
        const a = row('Top/A.html');
        const b = row('Top/B.html');
        const parent = a.parent_id;
        bindDestination(db, target);
        assert.equal(row('#root').parent_id, target.parentId);
        assert.equal(attributes(row('#root')).parentId, target.parentId);
        assert.equal(row('Top/A.html').parent_id, parent);
        assert.deepEqual(meta(db, 'destination'), target);
        const content = readBody(db, a.id);
        assert.deepEqual(hrefs(content), [
          '/' + target.workspaceId + '/' + b.id,
        ]);
        assert.deepEqual(hrefs(readBody(db, b.id)), [
          '/' + target.workspaceId + '/' + a.id,
        ]);
        assert(
          Object.values(content.blocks)
            .flatMap((block) => block.content ?? [])
            .some((leaf) => leaf.text === literal)
        );
        assert(!JSON.stringify(content).includes(DESTINATION_LINK_ATTRIBUTE));
        const updates = [...bodyMutations(db, a.id)];
        // A small in-memory server observes the actual ordered mutations.
        const nodes = new Map<
          string,
          {
            type: string;
            parentId: string;
            name: string;
            fields?: object;
            nameField?: { name: string };
          }
        >();
        const documents = new Map<string, YDoc>();
        const client = {
          target,
          rateLimitWaits: 0,
          rateLimitWaitMs: 0,
          async mutate(mutations: Mutation[]) {
            for (const mutation of mutations) {
              if (mutation.type === 'node.create') {
                const attrs = new YDoc(mutation.data.data).getObject<{
                  type: string;
                  parentId: string;
                  name: string;
                }>();
                nodes.set(mutation.data.nodeId, attrs);
              } else if (mutation.type === 'document.update') {
                const id = mutation.data.documentId;
                const doc = documents.get(id) ?? new YDoc();
                doc.applyUpdate(mutation.data.data);
                documents.set(id, doc);
              }
            }
            return mutations.map(({ id }) => ({ id, status: 200 }));
          },
          async snapshot(id: string) {
            const node = nodes.get(id);
            return {
              kind: node?.type ?? 'page',
              name: node?.name ?? 'Destination',
              children: [...nodes]
                .filter(([, attrs]) => attrs.parentId === id)
                .filter(([, attrs]) =>
                  ['page', 'database', 'record'].includes(attrs.type)
                )
                .map(([child]) => ({ id: child })),
              content: documents.get(id)?.getObject(),
              nextOffset: null,
              files: [],
              fields: node?.fields,
              values: node?.fields,
              nameField: node?.nameField?.name,
            } as unknown as PageExportSnapshot;
          },
        } as unknown as Parameters<typeof applyPlan>[1];
        await applyPlan(db, client, new Map(), 2, () => false);
        const sent = richTextContentSchema.parse(
          documents.get(a.id)?.getObject()
        );
        assert.deepEqual(sent, content);
        assert.deepEqual(hrefs(sent), ['/' + target.workspaceId + '/' + b.id]);
        await verifyPlan(db, client, target, row('#root').id);

        // Someone opens the page and the editor rewrites the body. Strict
        // verification must say so; the tolerant one must name that page and
        // still check everything else.
        const edited = documents.get(a.id)!.getObject() as { blocks?: unknown };
        const drifted = { ...edited, blocks: { ...(edited.blocks as object) } };
        documents.set(a.id, {
          getObject: () => ({ ...drifted, editedByHand: true }),
        } as unknown as NonNullable<ReturnType<typeof documents.get>>);
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id),
          /Body mismatch/
        );
        const tolerant = await verifyPlan(
          db,
          client,
          target,
          row('#root').id,
          true
        );
        assert.deepEqual(tolerant.editedBodies, [a.path]);
        assert.equal(tolerant.addedNodes, undefined);
        assert.ok(tolerant.pages > 0);

        // Someone types a row the import never made. Strict verification must
        // say so; the tolerant one names it and carries on. What the import
        // did make is still required: take one away and even the tolerant run
        // has to fail.
        const typed = '01mae6x0tfkbcjvn1e9ktjkn0jrc';
        const importedDb = (
          db.prepare('SELECT * FROM nodes').all() as PlannedNode[]
        ).find((item) => attributes(item).type === 'database')!;
        assert(importedDb);
        documents.set(a.id, {
          getObject: () => edited,
        } as unknown as NonNullable<ReturnType<typeof documents.get>>);
        nodes.set(typed, {
          type: 'record',
          parentId: importedDb.id,
          name: 'typed',
        });
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id),
          /Hierarchy mismatch/
        );
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id, true),
          /Hierarchy mismatch/
        );
        const grown = await verifyPlan(
          db,
          client,
          target,
          row('#root').id,
          true,
          true
        );
        assert.deepEqual(grown.addedNodes, [typed]);
        assert.deepEqual(grown.editedBodies, []);
        const grownReport = verificationReport(grown);
        assert.equal(grownReport.status, 'incomplete');
        assert.deepEqual(grownReport.hierarchyVerification, {
          mode: 'allow-added',
          addedNodes: [typed],
        });
        assert.deepEqual(grownReport.differences, [
          {
            code: 'destination-node-added',
            destination: { id: typed },
            message:
              'The destination holds a child not present in the saved import plan.',
          },
        ]);
        nodes.delete(typed);

        // A child the import made going missing still fails, tolerant or not.
        const strictSnapshot = client.snapshot.bind(client);
        client.snapshot = async (id: string, offset?: number) => {
          const snapshot = await strictSnapshot(id, offset);
          return (
            id === row('#root').id ? { ...snapshot, children: [] } : snapshot
          ) as PageExportSnapshot;
        };
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id, true, true),
          /Hierarchy mismatch/
        );
        // A planned child on the wrong parent cannot be classified as added,
        // even if the expected parent still returns it in another snapshot.
        client.snapshot = async (id: string, offset?: number) => {
          const snapshot = await strictSnapshot(id, offset);
          return id === a.id
            ? {
                ...snapshot,
                children: [
                  ...snapshot.children,
                  { id: b.id, name: 'B', kind: 'page' },
                ],
              }
            : snapshot;
        };
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id, true, true),
          /Hierarchy mismatch/
        );
        client.snapshot = strictSnapshot;

        const result = verificationReport(tolerant);
        await writeMigrationReport(directory, {
          mode: 'zip',
          runner: 'bulk',
          phase: 'verify',
          source: {},
          destination: {
            workspaceId: target.workspaceId,
            parentId: target.parentId,
          },
          counts: { pages: 1, databases: 0, records: 0 },
          ...result,
        });
        const reported = JSON.parse(
          await readFile(
            join(directory, 'migration-report.verify.json'),
            'utf8'
          )
        );
        assert.equal(reported.status, 'incomplete');
        assert.deepEqual(reported.bodyVerification.mismatches, [a.path]);
        assert.equal(reported.differenceCounts['body-comparison-mismatch'], 1);
        assert.equal(reported.differences[0].source.path, a.path);
        assert.equal(reported.hierarchyVerification.mode, 'strict');
        assert.deepEqual(reported.hierarchyVerification.addedNodes, []);
        for (const invalid of [
          null,
          undefined,
          { type: 'rich_text', blocks: 'corrupt' },
        ]) {
          documents.set(a.id, { getObject: () => invalid } as unknown as YDoc);
          await assert.rejects(
            () => verifyPlan(db, client, target, row('#root').id, true),
            /Missing or invalid destination body/
          );
          await assert.rejects(
            () => verifyPlan(db, client, target, row('#root').id, true, true),
            /Missing or invalid destination body/
          );
        }
        documents.set(a.id, {
          getObject: () => ({ type: 'rich_text', blocks: {} }),
        } as unknown as YDoc);
        assert.deepEqual(
          (await verifyPlan(db, client, target, row('#root').id, true))
            .editedBodies,
          [a.path]
        );
        documents.set(a.id, {
          getObject: () => edited,
        } as unknown as NonNullable<ReturnType<typeof documents.get>>);
        const originalSnapshot = client.snapshot.bind(client);
        for (const [change, reason] of [
          [{ kind: 'record' }, /Node kind mismatch/],
          [{ name: undefined }, /Node title mismatch/],
          [{ files: [{ id: 'unexpected' }] }, /Attachment references differ/],
        ] as const) {
          client.snapshot = async (id: string, offset?: number) =>
            ({
              ...(await originalSnapshot(id, offset)),
              ...(id === a.id ? change : {}),
            }) as PageExportSnapshot;
          await assert.rejects(
            () => verifyPlan(db, client, target, row('#root').id, true),
            reason
          );
          await assert.rejects(
            () => verifyPlan(db, client, target, row('#root').id, true, true),
            reason
          );
        }
        // A renamed page stops a strict run and is listed by a tolerant one.
        client.snapshot = async (id: string, offset?: number) =>
          ({
            ...(await originalSnapshot(id, offset)),
            ...(id === a.id ? { name: 'changed' } : {}),
          }) as PageExportSnapshot;
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id),
          /Node title mismatch/
        );
        for (const added of [false, true]) {
          const renamed = await verifyPlan(
            db,
            client,
            target,
            row('#root').id,
            true,
            added
          );
          const title = {
            path: a.path,
            id: a.id,
            imported: (attributes(a) as { name: string }).name,
            current: 'changed',
          };
          assert.deepEqual(renamed.editedTitles, [title]);
          const renamedReport = verificationReport(renamed);
          assert.equal(renamedReport.status, 'incomplete');
          assert.deepEqual(renamedReport.titleVerification, {
            mode: 'allow-edited',
            mismatches: [title],
          });
          assert.deepEqual(renamedReport.differences, [
            {
              code: 'title-comparison-mismatch',
              source: { path: a.path },
              destination: { id: a.id },
              message: 'Destination title differs from the saved import.',
            },
          ]);
        }
        client.snapshot = originalSnapshot;
        const allRows = db
          .prepare('SELECT * FROM nodes')
          .all() as PlannedNode[];
        for (const kind of ['database', 'record']) {
          const selected = allRows.find(
            (item) => attributes(item).type === kind
          )!;
          assert(selected);
          client.snapshot = async (id: string, offset?: number) =>
            ({
              ...(await originalSnapshot(id, offset)),
              ...(id === selected.id
                ? kind === 'database'
                  ? { fields: {} }
                  : { values: {} }
                : {}),
            }) as PageExportSnapshot;
          await assert.rejects(
            () => verifyPlan(db, client, target, row('#root').id, true),
            kind === 'database'
              ? /Database field mismatch/
              : /Record values differ/
          );
          await assert.rejects(
            () => verifyPlan(db, client, target, row('#root').id, true, true),
            kind === 'database'
              ? /Database field mismatch/
              : /Record values differ/
          );
        }
        client.snapshot = originalSnapshot;
        // A verified upload's bytes still have to match, even in tolerant mode.
        db.prepare(
          'INSERT INTO files(id,owner,path,size,hash) VALUES(?,?,?,?,?)'
        ).run('test-file', a.id, 'test.bin', 1, '0'.repeat(64));
        client.snapshot = async (id: string, offset?: number) =>
          ({
            ...(await originalSnapshot(id, offset)),
            ...(id === a.id ? { files: [{ id: 'test-file' }] } : {}),
          }) as PageExportSnapshot;
        client.download = async () => new Response('wrong bytes').body;
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id, true),
          /Attachment SHA-256 mismatch/
        );
        await assert.rejects(
          () => verifyPlan(db, client, target, row('#root').id, true, true),
          /Attachment SHA-256 mismatch/
        );
        db.prepare('DELETE FROM files WHERE id=?').run('test-file');
        client.snapshot = originalSnapshot;

        bindDestination(db, target);
        assert.deepEqual([...bodyMutations(db, a.id)], updates);
        assert.throws(
          () => bindDestination(db, target === targetA ? targetB : targetA),
          /destinations differ/
        );
      });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('binding split documents changes only identified import marks; legacy bodies are untouched', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-bind-structured-'));
  const id = '01maa1wzkrgw4acxecbna9bk2npg';
  const blocks = {
    b1: {
      id: 'b1',
      type: 'paragraph',
      parentId: 'doc',
      index: 'a',
      content: [
        { type: 'text', text: literal },
        {
          type: 'text',
          text: 'original link',
          marks: [{ type: 'link', attrs: { href: literal } }],
        },
        {
          type: 'text',
          text: 'import link'.repeat(400),
          marks: [
            {
              type: 'link',
              attrs: { href: literal, [DESTINATION_LINK_ATTRIBUTE]: id },
            },
          ],
        },
      ],
    },
  } satisfies Record<string, Block>;
  try {
    for (const portable of [true, false]) {
      await withCheckpoint(join(temporary, String(portable)), async (db) => {
        putMeta(db, 'binding', { selection: { target: targetA } });
        if (portable) putMeta(db, 'portableDestination', true);
        const parent = portable ? PLACEHOLDER_PARENT_ID : targetA.parentId;
        const insert = db.prepare(
          'INSERT INTO nodes(id,path,parent_id,attrs) VALUES(?,?,?,?)'
        );
        insert.run(
          'root',
          '#root',
          parent,
          JSON.stringify({ type: 'page', parentId: parent })
        );
        insert.run(
          id,
          'A.html',
          'root',
          JSON.stringify({ type: 'page', parentId: 'root' })
        );
        const plan = planDocument('doc', blocks, 2200);
        assert(!plan.blocked && plan.updates.length > 1);
        const save = db.prepare(
          'INSERT INTO body_updates(node_id,position,payload) VALUES(?,?,?)'
        );
        for (const [position, mutation] of plan.updates.entries())
          save.run('doc', position, JSON.stringify(mutation));
        if (portable)
          db.prepare('INSERT INTO destination_links VALUES(?)').run('doc');
        const before = [...bodyMutations(db, 'doc')];
        bindDestination(db, targetA);
        if (!portable) {
          assert.deepEqual([...bodyMutations(db, 'doc')], before);
          return;
        }
        const leaves = Object.values(readBody(db, 'doc').blocks).flatMap(
          (block) => block.content ?? []
        );
        assert.equal(leaves[0]?.text, literal);
        assert.equal(leaves[1]?.marks?.[0]?.attrs?.href, literal);
        assert.equal(
          leaves
            .slice(2)
            .map((leaf) => leaf.text)
            .join(''),
          'import link'.repeat(400)
        );
        for (const leaf of leaves.slice(2)) {
          assert.deepEqual(leaf.marks?.[0]?.attrs, {
            href: '/' + targetA.workspaceId + '/' + id,
          });
        }
        const bound = [...bodyMutations(db, 'doc')];
        bindDestination(db, targetA);
        assert.deepEqual([...bodyMutations(db, 'doc')], bound);
      });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('links to blocks lead to them after the plan is bound', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-destination-'));
  const uuid = (digit: string) =>
    [8, 4, 4, 4, 12].map((length) => digit.repeat(length)).join('-');
  try {
    const zip = new Zip();
    const a = 'A ' + '1'.repeat(32) + '.html';
    const b = 'B ' + '2'.repeat(32) + '.html';
    zip.addFile(
      a,
      Buffer.from(
        page(
          `<h2 id="${uuid('a')}">Here</h2><p><a href="#${'a'.repeat(32)}">same</a></p>` +
            `<p><a href="https://www.notion.so/B-${'2'.repeat(32)}?pvs=4#${'b'.repeat(32)}">later</a></p>` +
            `<p><a href="${encodeURI(b)}#${uuid('c')}">gone</a></p>`
        )
      )
    );
    zip.addFile(
      b,
      Buffer.from(
        page(
          `<ul id="${uuid('d')}"><li>One</li></ul><ul id="${uuid('b')}"><li>Two</li></ul>` +
            `<p><a href="${encodeURI(a)}#${'a'.repeat(32)}">earlier</a></p>`
        )
      )
    );
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    await withCheckpoint(temporary, async (db) => {
      await withArchive(path, temporary, limits, (archive) =>
        buildPlan(db, archive, 'Migration')
      );
      bindDestination(db, targetA);
      const id = (path: string) =>
        String(db.prepare('SELECT id FROM nodes WHERE path=?').get(path)!.id);
      const bodies = [a, b].map((path) =>
        Object.values(readBody(db, id(path)).blocks)
      );
      const links = Object.fromEntries(
        bodies
          .flat()
          .flatMap((block) => block.content ?? [])
          .flatMap((leaf) =>
            (leaf.marks ?? []).map((mark) => [leaf.text, mark.attrs?.href])
          )
      );
      const heading = bodies[0]!.find((block) => block.type === 'heading2')!;
      const text = bodies[1]!.find(
        (block) => block.content?.[0]?.text === 'Two'
      )!;
      const base = '/' + targetA.workspaceId + '/';
      assert.deepEqual(links, {
        same: `${base}${id(a)}#block=${heading.id}`,
        later: `${base}${id(b)}#block=${text.parentId}`,
        gone: base + id(b),
        earlier: `${base}${id(a)}#block=${heading.id}`,
      });
      assert(!JSON.stringify(bodies).includes('importBlockId'));
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('icons are uploaded before the pages that carry them', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tsuzunowa-destination-'));
  const headed = (icon: string) =>
    '<header><div class="page-header-icon undefined">' +
    icon +
    '</div></header>' +
    page('<p>Text</p>');
  const image = (src: string) => headed(`<img class="icon" src="${src}"/>`);
  const dune = 'Dune ' + 'b'.repeat(32) + '.html';
  try {
    const zip = new Zip();
    for (const [path, text] of Object.entries({
      ['Books ' + 'a'.repeat(32) + '.csv']: 'Name,Year\nDune,1965',
      ['Books ' + 'a'.repeat(32) + '.html']: headed(
        '<span class="icon" data-emoji="👩🏽‍💻"></span>'
      ).replace(
        '<p>Text</p>',
        `<div id="${'a'.repeat(32)}"><table class="collection-content"><tr><th>Name</th><th>Year</th></tr><tr id="${'b'.repeat(32)}"><td><a href="${encodeURI(dune)}">Dune</a></td><td>1965</td></tr></table></div>`
      ),
      [dune]: image('icons/worm.png'),
      'Same.html': image('icons/worm.png'),
      'Emoji.html': headed('<span class="icon" data-emoji="😀"></span>'),
      'Broken.html': image('icons/broken.jpg'),
      'Away.html': image('https://example.com/book.svg'),
      'icons/worm.png': 'worm',
      'icons/broken.jpg': 'broken',
    }))
      zip.addFile(path, Buffer.from(text));
    const path = join(temporary, 'export.zip');
    zip.writeZip(path);
    const avatar = '01jhzbza2kpyfc2qerwxx8vm06av';
    const uploads: string[] = [];
    const created = new Map<string, Record<string, unknown>>();
    const client = {
      target: targetA,
      rateLimitWaits: 0,
      rateLimitWaitMs: 0,
      async uploadIcon(
        file: { stream(): Promise<AsyncIterable<Buffer>> },
        type: string
      ) {
        let text = '';
        for await (const chunk of await file.stream()) text += chunk;
        assert.equal(created.size, 0);
        uploads.push(type + ' ' + text);
        if (text === 'broken') throw new HttpError('Unreadable', 500);
        return avatar;
      },
      async mutate(mutations: Mutation[]) {
        for (const mutation of mutations)
          if (mutation.type === 'node.create')
            created.set(
              mutation.data.nodeId,
              new YDoc(mutation.data.data).getObject()
            );
        return mutations.map(({ id }) => ({ id, status: 200 }));
      },
    } as unknown as Parameters<typeof applyPlan>[1];
    await withCheckpoint(temporary, (db) =>
      withArchive(path, temporary, limits, async (archive) => {
        const summary = await buildPlan(db, archive, 'Migration');
        assert.equal(summary.missingIcons, 1);
        assert.equal(summary.unassignedExportAttachments, undefined);
        const apply = (operations?: number) =>
          applyPlan(
            db,
            client,
            archive,
            10,
            () => false,
            operations,
            false,
            1,
            1,
            undefined,
            undefined,
            undefined,
            [0, 0]
          );
        // Stopped after the first icon, then resumed.
        await apply(1);
        assert.equal(new Set(uploads).size, 1);
        await apply();
        const avatarOf = (path: string) => {
          const id = db.prepare('SELECT id FROM nodes WHERE path=?').get(path)!;
          const { type, avatar } = created.get(String(id.id))!;
          return [type, avatar];
        };
        assert.deepEqual(avatarOf(dune), ['record', avatar]);
        assert.deepEqual(avatarOf('Same.html'), ['page', avatar]);
        assert.deepEqual(avatarOf('Emoji.html'), [
          'page',
          '01jhzbza2kpyfc2qerwxx8vm06es',
        ]);
        const [type, skin] = avatarOf('Books ' + 'a'.repeat(32) + '.html');
        assert.equal(type, 'database');
        assert.match(String(skin), /^[a-z0-9]{26}es$/);
        assert.deepEqual(avatarOf('Broken.html'), ['page', undefined]);
        assert.deepEqual(avatarOf('Away.html'), ['page', undefined]);

        const nodes = db
          .prepare('SELECT * FROM nodes')
          .all() as unknown as PlannedNode[];
        const bodies = new Map(
          nodes.map(({ id }) => {
            const doc = new YDoc();
            const updates = [...bodyMutations(db, id)];
            for (const { data } of updates) doc.applyUpdate(data.data);
            return [id, updates.length ? doc.getObject() : null];
          })
        );
        let namesIcons = true;
        const reader = {
          ...client,
          async snapshot(id: string) {
            const node = created.get(id) as
              | {
                  type: string;
                  name: string;
                  fields?: object;
                  nameField?: { name: string };
                  avatar?: string;
                }
              | undefined;
            return {
              kind: node?.type ?? 'page',
              name: node?.name ?? 'Destination',
              children: [...created]
                .filter(
                  ([, { parentId, type }]) =>
                    parentId === id && type !== 'database_view'
                )
                .map(([child]) => ({ id: child })),
              content: bodies.get(id),
              nextOffset: null,
              files: [],
              fields: node?.fields,
              values: node?.fields,
              nameField: node?.nameField?.name,
              ...(namesIcons && { transfer: { avatar: node?.avatar } }),
            } as unknown as PageExportSnapshot;
          },
        } as unknown as Parameters<typeof verifyPlan>[1];
        const verify = (edited = false) =>
          verifyPlan(db, reader, targetA, summary.rootId, edited);
        const same = await verify();
        assert.equal(same.icons, 4);
        assert.equal(verificationReport(same).status, 'verified');

        const emoji = nodes.find(({ path }) => path === 'Emoji.html')!;
        const before = created.get(emoji.id)!;
        // Changed, taken away, and put on a page that came without one.
        for (const [node, now] of [
          [emoji, avatar],
          [emoji, undefined],
          [nodes.find(({ path }) => path === 'Away.html')!, avatar],
        ] as const) {
          const original = created.get(node.id)!;
          created.set(node.id, { ...original, avatar: now });
          await assert.rejects(() => verify(), /Icon mismatch/);
          const edited = await verify(true);
          assert.deepEqual(edited.editedIcons, [node.path]);
          const report = verificationReport(edited);
          assert.equal(report.status, 'incomplete');
          assert.equal(report.differences[0]!.code, 'icon-comparison-mismatch');
          created.set(node.id, original);
        }
        assert.equal(created.get(emoji.id), before);

        // An older server says nothing about icons, which is no agreement.
        namesIcons = false;
        const old = await verify();
        assert.deepEqual([old.icons, old.uncheckedIcons], [0, 4]);
        assert.equal(verificationReport(old).status, 'incomplete');
      })
    );
    assert.deepEqual(uploads.toSorted(), [
      ...Array(3).fill('image/jpeg broken'),
      'image/png worm',
    ]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
