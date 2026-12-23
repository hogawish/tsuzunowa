import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  clearPlan,
  putMeta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { harvestForPlan } from './harvest';
import { buildPlan } from './plan';
import { buildSourceUnion } from './source-union';
import { applyPlan, verifyPlan } from './transfer';

const D = 'c'.repeat(32),
  R = 'd'.repeat(32),
  S = 'e'.repeat(32);
const page = (body: string) => '<div class="page-body">' + body + '</div>';
const row = (href: string) =>
  '<h1 class="page-title">Row</h1><table class="properties"></table>' +
  page(
    '<p>Row sentinel</p><figure class="link-to-page" id="' +
      S +
      '"><a href="' +
      href +
      '">Sub</a></figure>'
  );
const digest = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const zipBytes = (files: Record<string, string>) => {
  const zip = new Zip();
  for (const [path, text] of Object.entries(files))
    zip.addFile(path, Buffer.from(text));
  return zip.toBuffer();
};

for (const flatFirst of [true, false])
  test(
    'real harvest preserves row body and record child with standalone SHA ' +
      (flatFirst ? 'first' : 'last'),
    async (t) => {
      const output = await mkdtemp(join(tmpdir(), 'notion-multi-harvest-'));
      t.after(() => rm(output, { recursive: true, force: true }));
      let pair: Buffer[] | undefined;
      // Exercise both actual SHA sort orders, rather than just reversing config.
      for (let nonce = 0; nonce < 128; nonce++) {
        const nested = zipBytes({
          ['Tasks ' + D + '.csv']: 'Name\nRow',
          ['Tasks ' + D + '/Row ' + R + '.html']: row(
            'Row ' + R + '/Sub ' + S + '.html'
          ),
          ['Tasks ' + D + '/Row ' + R + '/Sub ' + S + '.html']: page(
            '<p>Sub sentinel</p>'
          ),
          'padding.txt': 'nested-' + nonce,
        });
        const flat = zipBytes({
          ['Row ' + R + '.html']: row('Sub ' + S + '.html'),
          ['Sub ' + S + '.html']: page('<p>Sub sentinel</p>'),
          'padding.txt': 'flat-' + nonce,
        });
        if (digest(flat) < digest(nested) === flatFirst) {
          pair = [nested, flat];
          break;
        }
      }
      assert(pair, 'construct both source fingerprint orders');
      const inputs = [];
      for (const [index, bytes] of pair.entries()) {
        const path = join(output, index + '.zip');
        await writeFile(path, bytes);
        inputs.push(await fingerprintZip(path));
      }
      assert.equal(inputs[1]!.sha256 < inputs[0]!.sha256, flatFirst);
      const apiReads: string[] = [];
      t.mock.method(globalThis, 'fetch', async (input: string) => {
        const url = new URL(String(input));
        assert.equal(url.hostname, 'api.notion.com');
        const id = url.pathname.split('/').at(-1)!.replaceAll('-', '');
        apiReads.push(id);
        assert(
          [D, R, S].includes(id),
          'only declared synthetic sources are read'
        );
        const parent =
          id === D
            ? { type: 'workspace', workspace: true }
            : id === R
              ? { type: 'database_id', database_id: D }
              : { type: 'page_id', page_id: R };
        return Response.json({
          object: id === D ? 'database' : 'page',
          parent,
        });
      });
      await withCheckpoint(output, (db) =>
        withArchiveSet(
          inputs,
          output,
          { maxEntries: 100, maxExpandedBytes: 1024 ** 2 },
          async (archive) => {
            putMeta(db, 'pendingHarvestPlan', true);
            const first = await buildPlan(
              db,
              archive,
              'Harvest',
              undefined,
              undefined,
              false,
              undefined,
              await buildSourceUnion(archive)
            );
            assert.equal(first.records, 1);
            assert.deepEqual(first.rowBodyDifferences, []);
            const harvested = await harvestForPlan({
              db,
              summary: first,
              output,
              token: 'synthetic',
            });
            assert.equal(harvested.parents.parents[R]?.parent, D);
            assert.equal(harvested.parents.parents[S]?.parent, R);
            assert.equal(
              harvested.counts.databasesAsked,
              0,
              'a settled first pass needs no source row query'
            );
            clearPlan(db);
            const parents = new Map(Object.entries(harvested.parents.parents));
            const plan = await buildPlan(
              db,
              archive,
              'Harvest',
              undefined,
              parents,
              false,
              harvested.rows,
              await buildSourceUnion(archive, parents)
            );
            db.exec("DELETE FROM meta WHERE name='pendingHarvestPlan'");
            assert.deepEqual(plan.sourceConflicts, []);
            assert.equal(plan.records, 1);
            assert.equal(plan.unclaimedRowPages, 0);
            assert.deepEqual(plan.rowBodyDifferences, []);
            const planned = db
              .prepare('SELECT * FROM nodes')
              .all() as PlannedNode[];
            const bySource = (id: string) =>
              planned.filter(
                (node) => attributes(node).metadata?.['notion.id'] === id
              );
            for (const id of [D, R, S]) assert.equal(bySource(id).length, 1);
            const database = bySource(D)[0]!,
              record = bySource(R)[0]!,
              child = bySource(S)[0]!;
            assert.equal(attributes(record).type, 'record');
            assert.equal(record.parent_id, database.id);
            assert.equal(child.parent_id, record.id);
            const target = {
              apiUrl: 'http://localhost',
              workspaceId: 'workspace',
              userId: 'user',
              parentId: 'parent',
            };
            const saved = new Map<string, ReturnType<typeof attributes>>(),
              documents = new Map<string, YDoc>();
            let sent = 0;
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
                    const id = mutation.data.documentId,
                      doc = documents.get(id) ?? new YDoc();
                    doc.applyUpdate(mutation.data.data);
                    documents.set(id, doc);
                  }
                }
                return mutations.map(({ id }) => ({ id, status: 200 }));
              },
              async snapshot(id: string) {
                const node = saved.get(id);
                return {
                  kind: node?.type ?? 'page',
                  name: node && 'name' in node ? node.name : 'Destination',
                  content: documents.get(id)?.getObject(),
                  nextOffset: null,
                  files: [],
                  children: [...saved]
                    .filter(
                      ([, attrs]) =>
                        attrs.parentId === id &&
                        ['page', 'database', 'record'].includes(attrs.type)
                    )
                    .map(([childId]) => ({ id: childId })),
                  fields: node?.type === 'database' ? node.fields : undefined,
                  nameField:
                    node?.type === 'database'
                      ? node.nameField?.name
                      : undefined,
                  values: node?.type === 'record' ? node.fields : undefined,
                } as unknown as PageExportSnapshot;
              },
            } as unknown as Parameters<typeof applyPlan>[1];
            await applyPlan(db, client, archive, 2, () => false);
            const verified = await verifyPlan(db, client, target, plan.rootId);
            assert.equal(verified.records, 1);
            assert.equal(verified.databases, 1);
            assert.match(
              JSON.stringify(documents.get(record.id)?.getObject()),
              /Row sentinel/
            );
            assert.match(
              JSON.stringify(documents.get(child.id)?.getObject()),
              /Sub sentinel/
            );
            assert(
              JSON.stringify(documents.get(record.id)?.getObject()).includes(
                child.id
              )
            );
            assert.equal(saved.get(child.id)?.parentId, record.id);
            const before = sent;
            assert.equal(
              await applyPlan(db, client, archive, 2, () => false),
              0
            );
            assert.equal(sent, before);
            await verifyPlan(db, client, target, plan.rootId);
          }
        )
      );
      assert.deepEqual(new Set(apiReads), new Set([D, R, S]));
    }
  );
