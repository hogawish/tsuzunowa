import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import type { Mutation, PageExportSnapshot } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { fingerprintZip } from './archive';
import { withArchiveSet } from './archive-set';
import {
  attributes,
  bodyMutations,
  meta,
  type PlannedFile,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan, type NotionParent } from './plan';
import { buildSourceUnion } from './source-union';
import { applyPlan, HttpError, verifyPlan } from './transfer';
const P = '1'.repeat(32),
  C = '2'.repeat(32),
  D = '3'.repeat(32),
  R = '4'.repeat(32),
  S = '5'.repeat(32);
const page = (title: string, content: string) =>
  '<h1 class="page-title">' +
  title +
  '</h1><div class="page-body">' +
  content +
  '</div>';
const rowBody = (image: string) =>
  '<table class="properties"><tr class="property-row-select"><th>State</th><td><span class="selected-value">Ready</span></td></tr></table>' +
  page('Row', '<p>Original row sentinel</p><img src="' + image + '">');
const linked =
  '<div id="' +
  D +
  '"><table class="collection-content"><caption>Selected tasks</caption><tr><th>Name</th><th>State</th></tr><tr id="' +
  R +
  '"><td><a href="Row ' +
  R +
  '.html">Row</a></td><td>Ready</td></tr></table></div>';
const limits = { maxEntries: 100, maxExpandedBytes: 1024 ** 2 };

test('canonical multi-ZIP plan shares its real DB/record, source parent hierarchy and local asset context', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'notion-multi-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const csv =
    'Name,State,Body page\nRow,Ready,Tasks ' + D + '/Row ' + R + '.html';
  const parts = [
    {
      ['Parent ' + P + '.html']: page(
        'Parent',
        '<p>Parent sentinel</p><img src="photo.png"><div class="page-link-to-page"><a href="Child ' +
          C +
          '.html">Child</a></div>'
      ),
      ['Parent ' + P + '/Tasks ' + D + '.csv']: csv,
      ['Parent ' + P + '/Tasks ' + D + '/Row ' + R + '.html']:
        rowBody('../../row.png'),
      'row.png': 'same original media bytes',
      'photo.png': 'parent original image',
    },
    {
      ['Child ' + C + '.html']: page(
        'Child',
        '<p>Child sentinel</p><img src="photo.png">'
      ),
      ['Tasks ' + D + '.csv']: csv,
      ['Tasks ' + D + '.html']: page('Tasks', linked),
      ['Row ' + R + '.html']: rowBody('row.png'),
      ['Dashboard ' + S + '.html']: page(
        'Dashboard',
        '<p>Dashboard sentinel</p>' + linked
      ),
      'row.png': 'same original media bytes',
      'photo.png': 'child original image',
    },
  ];
  const inputs = [];
  for (const [index, files] of parts.entries()) {
    const zip = new Zip();
    for (const [path, text] of Object.entries(files))
      zip.addFile(path, Buffer.from(text));
    const path = join(directory, index + '.zip');
    zip.writeZip(path);
    inputs.push(await fingerprintZip(path));
  }
  const parents = new Map<string, NotionParent>([
    [P, { parent: null, kind: 'page' }],
    [C, { parent: P, kind: 'page' }],
    [D, { parent: P, kind: 'page' }],
    [R, { parent: D, kind: 'database' }],
    [S, { parent: P, kind: 'page' }],
  ]);
  await withCheckpoint(directory, (db) =>
    withArchiveSet(inputs, directory, limits, async (archive) => {
      const union = await buildSourceUnion(archive, parents);
      assert.deepEqual(union.conflicts, []);
      const plan = await buildPlan(
        db,
        archive,
        'Multiple source ZIPs',
        undefined,
        parents,
        false,
        undefined,
        union
      );
      const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
      const bySource = (source: string) =>
        nodes.filter(
          (node) => attributes(node).metadata?.['notion.id'] === source
        );
      for (const id of [P, C, D, R, S])
        assert.equal(bySource(id).length, 1, id);
      const parent = bySource(P)[0]!,
        child = bySource(C)[0]!,
        database = bySource(D)[0]!,
        record = bySource(R)[0]!,
        dashboard = bySource(S)[0]!;
      assert.equal(attributes(database).type, 'database');
      assert.equal(attributes(record).type, 'record');
      assert.equal(child.parent_id, parent.id);
      assert.equal(database.parent_id, parent.id);
      assert.equal(record.parent_id, database.id);
      assert.equal(dashboard.parent_id, parent.id);
      assert.equal(plan.databases, 1);
      assert.equal(plan.records, 1);
      assert.equal(plan.attachments, 3);
      assert.equal(plan.linkedDatabaseViews, 1);
      const body = (node: PlannedNode) =>
        JSON.stringify(
          new YDoc(
            [...bodyMutations(db, node.id)].map(({ data }) => data.data)
          ).getObject()
        );
      assert.match(body(record), /Original row sentinel/);
      assert.match(body(child), /Child sentinel/);
      assert(body(parent).includes(child.id));
      assert(body(dashboard).includes(database.id));
      assert.equal(plan.sourceAliases, 2);
      assert.equal(
        db
          .prepare(
            "SELECT count(*) n FROM zip_source_entries WHERE state='alias'"
          )
          .get()!.n,
        2
      );
      assert((meta<unknown[]>(db, 'source-roots') ?? []).length > 0);

      // Consume actual planner mutations and streams, not planner snapshots.
      const target = {
        apiUrl: 'http://localhost',
        workspaceId: 'workspace',
        userId: 'user',
        parentId: 'parent',
      };
      const saved = new Map<string, ReturnType<typeof attributes>>();
      const documents = new Map<string, YDoc>();
      const media = new Map<string, Buffer>();
      let mutationsSent = 0,
        revoked = false;
      const client = {
        target,
        rateLimitWaits: 0,
        rateLimitWaitMs: 0,
        async mutate(mutations: Mutation[]) {
          if (revoked)
            throw new HttpError('fixture authorization revoked (403)', 403);
          for (const mutation of mutations) {
            mutationsSent++;
            if (mutation.type === 'node.create') {
              assert(!saved.has(mutation.data.nodeId), 'no duplicate create');
              saved.set(
                mutation.data.nodeId,
                new YDoc(mutation.data.data).getObject()
              );
            } else if (mutation.type === 'document.update') {
              const id = mutation.data.documentId;
              const doc = documents.get(id) ?? new YDoc();
              doc.applyUpdate(mutation.data.data);
              documents.set(id, doc);
            }
          }
          return mutations.map(({ id }) => ({ id, status: 200 }));
        },
        async upload(
          file: PlannedFile,
          entry: { stream: () => Promise<AsyncIterable<Buffer>> }
        ) {
          const chunks: Buffer[] = [];
          for await (const chunk of await entry.stream()) chunks.push(chunk);
          const bytes = Buffer.concat(chunks);
          assert.equal(bytes.length, file.size);
          assert.equal(
            bytes.toString(),
            file.owner === parent.id
              ? 'parent original image'
              : file.owner === child.id
                ? 'child original image'
                : 'same original media bytes'
          );
          media.set(file.id, bytes);
          return {
            hash: createHash('sha256').update(bytes).digest('hex'),
            verified: true,
          };
        },
        async download(id: string) {
          return new Response(media.get(id)!).body;
        },
        async snapshot(id: string) {
          const node = saved.get(id);
          return {
            kind: node?.type ?? 'page',
            name: node && 'name' in node ? node.name : 'Destination',
            content: documents.get(id)?.getObject(),
            nextOffset: null,
            children: [...saved]
              .filter(
                ([, attrs]) =>
                  attrs.parentId === id &&
                  ['page', 'database', 'record'].includes(attrs.type)
              )
              .map(([child]) => ({ id: child })),
            files: [...saved]
              .filter(
                ([, attrs]) => attrs.parentId === id && attrs.type === 'file'
              )
              .map(([file]) => ({ id: file })),
            fields: node?.type === 'database' ? node.fields : undefined,
            nameField:
              node?.type === 'database' ? node.nameField?.name : undefined,
            values: node?.type === 'record' ? node.fields : undefined,
          } as unknown as PageExportSnapshot;
        },
      } as unknown as Parameters<typeof applyPlan>[1];
      await applyPlan(db, client, archive, 1, () => false, 1);
      const firstSent = mutationsSent;
      revoked = true;
      await assert.rejects(
        applyPlan(db, client, archive, 1, () => false),
        /403/
      );
      assert.equal(mutationsSent, firstSent);
      revoked = false;
      await applyPlan(db, client, archive, 2, () => false);
      const counts = await verifyPlan(db, client, target, plan.rootId);
      assert.equal(counts.records, 1);
      assert.equal(counts.databases, 1);
      assert.equal(counts.attachments, 3);
      assert.match(
        JSON.stringify(documents.get(record.id)?.getObject()),
        /Original row sentinel/
      );
      assert.equal(saved.get(child.id)?.parentId, parent.id);
      const completed = mutationsSent;
      assert.equal(await applyPlan(db, client, archive, 2, () => false), 0);
      assert.equal(mutationsSent, completed);
      await verifyPlan(db, client, target, plan.rootId);
    })
  );
});

test('harvested ancestry takes precedence over a flat export link in the other direction', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'notion-multi-ancestry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sources = [];
  for (const [index, [name, content]] of [
    [
      'Old parent ' + P + '.html',
      page(
        'Old parent',
        '<div class="page-link-to-page"><a href="Child ' +
          C +
          '.html">Child</a></div>'
      ),
    ],
    ['Child ' + C + '.html', page('Child', '<p>Now the real root</p>')],
  ].entries()) {
    const zip = new Zip();
    zip.addFile(name!, Buffer.from(content!));
    const path = join(directory, index + '.zip');
    zip.writeZip(path);
    sources.push(await fingerprintZip(path));
  }
  const parents = new Map<string, NotionParent>([
    [C, { parent: null, kind: 'page' }],
    [P, { parent: C, kind: 'page' }],
  ]);
  await withCheckpoint(directory, (db) =>
    withArchiveSet(sources, directory, limits, async (archive) => {
      const union = await buildSourceUnion(archive, parents);
      assert.deepEqual(union.conflicts, []);
      const plan = await buildPlan(
        db,
        archive,
        'Ancestry',
        undefined,
        parents,
        false,
        undefined,
        union
      );
      const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
      const p = nodes.find(
        (node) => attributes(node).metadata?.['notion.id'] === P
      )!;
      const c = nodes.find(
        (node) => attributes(node).metadata?.['notion.id'] === C
      )!;
      assert.equal(p.parent_id, c.id);
      assert.equal(c.parent_id, plan.rootId);
    })
  );
});
