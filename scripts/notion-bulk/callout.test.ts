import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import Zip from 'adm-zip';

import {
  richTextContentSchema,
  type Mutation,
  type PageExportSnapshot,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import { withArchive, type ArchiveFile } from './archive';
import {
  attributes,
  meta,
  withCheckpoint,
  type PlannedNode,
} from './checkpoint';
import { buildPlan, planDifferences, type PlanSummary } from './plan';
import { applyPlan, HttpError, verifyPlan } from './transfer';

test('HTML and Markdown Callouts retain native DB/row/page IDs, body attachments and checkpoint replay', async (t) => {
  for (const sourceKind of ['html', 'aside', 'markdown', 'mixed-icon-body']) {
    const markdown = sourceKind === 'markdown';
    const output = await mkdtemp(join(tmpdir(), 'notion-callout-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const p = 'a'.repeat(32),
      d = 'b'.repeat(32),
      r = 'c'.repeat(32),
      c = 'd'.repeat(32);
    const stem = 'Page ' + p,
      dbPath = stem + '/Tasks ' + d;
    const image = Buffer.from([137, 80, 78, 71, 1, 2, 3, 4]);
    const zip = new Zip();
    let html =
      '<p>Before</p><figure class="callout block-color-red"><span class="icon">💡</span><div><p>Body sentinel</p><pre><code>const zipCode = 1;\n  keep();</code></pre><a href="' +
      dbPath +
      '.csv">Tasks</a><figure class="image"><img src="image.png"/></figure><a href="' +
      stem +
      '/Child ' +
      c +
      '.html">Child</a><figure class="callout block-color-blue_background"><p>Inner sentinel</p></figure></div></figure><p>After</p>';
    let md =
      'Before\n\n<callout icon="💡" color="red">\nBody sentinel\n\n```js\nconst zipCode = 1;\n  keep();\n```\n\n[Tasks](' +
      encodeURI(dbPath + '.csv') +
      ')\n\n![Image](image.png)\n\n[Child](' +
      encodeURI(stem + '/Child ' + c + '.html') +
      ')\n\n<callout color="blue_bg">\nInner sentinel\n</callout>\n</callout>\n\nAfter';
    html = html.replace(
      '<p>Body sentinel</p>',
      '<p>Body sentinel <code><a href="https://example.com/target">ExternalCode</a></code> <a href="' +
        stem +
        '/Child ' +
        c +
        '.html"><code>InternalCode</code></a> <code>PlainCode</code></p>'
    );
    md = md.replace(
      'Body sentinel',
      'Body sentinel [`ExternalCode`](https://example.com/target) [`InternalCode`](' +
        encodeURI(stem + '/Child ' + c + '.html') +
        ') `PlainCode`'
    );
    if (sourceKind === 'aside')
      html = html
        .replace(
          '<figure class="callout block-color-red"><span class="icon">💡</span><div>',
          '<aside class="block-color-red callout" data-notion-callout=""><div style="font-size:1.5em"><span class="icon" data-emoji="💡"></span></div><div style="width:100%">'
        )
        .replace(
          '<figure class="callout block-color-blue_background"><p>Inner sentinel</p></figure></div></figure>',
          '<aside class="block-color-blue_background callout" data-notion-callout=""><div style="width:100%"><p>Inner sentinel</p></div></aside></div></aside>'
        );
    if (sourceKind === 'mixed-icon-body')
      html = html
        .replace(
          '<span class="icon">💡</span>',
          '<div class="icon"><img src="image.png"/><p>Actual body sentinel</p></div>'
        )
        .replace('<figure class="image"><img src="image.png"/></figure>', '');
    zip.addFile(
      stem + (markdown ? '.md' : '.html'),
      Buffer.from(markdown ? md : html)
    );
    zip.addFile(dbPath + '.csv', Buffer.from('Name,Status\nRow,Ready'));
    zip.addFile(
      dbPath + '/Row ' + r + '.html',
      Buffer.from('<p>Row body sentinel</p>')
    );
    zip.addFile(
      stem + '/Child ' + c + '.html',
      Buffer.from('<p>Child body sentinel</p>')
    );
    zip.addFile('image.png', image);
    zip.writeZip(join(output, 'source.zip'));
    await withCheckpoint(output, (db) =>
      withArchive(
        join(output, 'source.zip'),
        output,
        { maxEntries: 100, maxExpandedBytes: 1024 ** 2 },
        async (archive) => {
          const plan = await buildPlan(db, archive, 'Callout');
          assert.equal(plan.databases, 1);
          assert.equal(plan.records, 1);
          assert.equal(plan.attachments, 1);
          assert.equal(
            planDifferences(plan).some(
              (entry) => entry.code === 'callout-structure'
            ),
            sourceKind === 'mixed-icon-body'
          );
          const nodes = db
            .prepare('SELECT * FROM nodes')
            .all() as PlannedNode[];
          const bySource = (id: string) =>
            nodes.find(
              (node) => attributes(node).metadata?.['notion.id'] === id
            )!;
          const parent = bySource(p),
            database = bySource(d),
            record = bySource(r),
            child = bySource(c);
          assert(parent && database && record && child);
          assert.equal(record.parent_id, database.id);
          const saved = new Map<string, ReturnType<typeof attributes>>(),
            documents = new Map<string, YDoc>();
          const files = new Map<string, { owner: string; bytes: Buffer }>();
          let mutations = 0,
            uploads = 0;
          const target = {
            apiUrl: 'http://localhost',
            workspaceId: 'workspace',
            userId: 'user',
            parentId: 'parent',
          };
          const client = {
            target,
            rateLimitWaits: 0,
            rateLimitWaitMs: 0,
            async mutate(input: Mutation[]) {
              for (const mutation of input) {
                mutations++;
                if (mutation.type === 'node.create') {
                  assert(!saved.has(mutation.data.nodeId));
                  saved.set(
                    mutation.data.nodeId,
                    new YDoc(mutation.data.data).getObject()
                  );
                } else if (mutation.type === 'document.update') {
                  const id = mutation.data.documentId,
                    doc = documents.get(id) ?? new YDoc();
                  doc.applyUpdate(mutation.data.data);
                  documents.set(id, doc);
                }
              }
              return input.map(({ id }) => ({ id, status: 200 }));
            },
            async upload(
              file: { id: string; owner: string },
              source: ArchiveFile
            ) {
              const chunks: Buffer[] = [];
              for await (const chunk of await source.stream())
                chunks.push(Buffer.from(chunk));
              const bytes = Buffer.concat(chunks);
              assert.deepEqual(bytes, image);
              files.set(file.id, { owner: file.owner, bytes });
              uploads++;
              return {
                hash: createHash('sha256').update(bytes).digest('hex'),
                verified: true,
              };
            },
            async download(id: string) {
              return new Response(new Uint8Array(files.get(id)!.bytes)).body;
            },
            async snapshot(id: string) {
              const node = saved.get(id);
              return {
                kind: node?.type ?? 'page',
                name: node && 'name' in node ? node.name : 'Destination',
                content: documents.get(id)?.getObject(),
                nextOffset: null,
                files: [...files]
                  .filter(([, file]) => file.owner === id)
                  .map(([id]) => ({ id })),
                children: [...saved]
                  .filter(
                    ([, attrs]) =>
                      attrs.parentId === id &&
                      ['page', 'database', 'record'].includes(attrs.type)
                  )
                  .map(([id]) => ({ id })),
                fields: node?.type === 'database' ? node.fields : undefined,
                nameField:
                  node?.type === 'database' ? node.nameField?.name : undefined,
                values: node?.type === 'record' ? node.fields : undefined,
              } as unknown as PageExportSnapshot;
            },
          } as unknown as Parameters<typeof applyPlan>[1];
          await applyPlan(db, client, archive, 2, () => false);
          const verified = await verifyPlan(db, client, target, plan.rootId);
          assert.equal(verified.attachments, 1);
          assert.equal(verified.records, 1);
          const content = documents.get(parent.id)!.getObject() as {
            blocks: Record<
              string,
              {
                id: string;
                type: string;
                parentId: string;
                attrs?: { container?: boolean; icon?: string };
                content?: { text: string }[];
              }
            >;
          };
          const blocks = Object.values(content.blocks),
            outer = blocks.find((b) => b.attrs?.container)!;
          assert.equal(blocks.filter((b) => b.attrs?.container).length, 2);
          assert.equal(content.blocks[database.id]?.parentId, outer.id);
          assert.equal(content.blocks[child.id]?.parentId, outer.id);
          const file = blocks.find((b) => b.type === 'file')!;
          assert.equal(file.parentId, outer.id);
          assert(files.has(file.id));
          const code = blocks.find((block) => block.type === 'codeBlock')!;
          assert.equal(code.parentId, outer.id);
          assert.equal(
            code.content?.map((text) => text.text).join(''),
            'const zipCode = 1;\n  keep();' + (markdown ? '\n' : '')
          );
          assert(!JSON.stringify(code.content).includes('"marks"'));
          const runs = blocks.flatMap((block) => block.content ?? []) as {
            text: string;
            marks?: { type: string; attrs?: { href?: string } }[];
          }[];
          for (const [label, href] of [
            ['ExternalCode', 'https://example.com/target'],
            ['InternalCode', '/workspace/' + child.id],
          ]) {
            const run = runs.find((run) => run.text === label)!;
            assert.equal(
              run.marks?.find((mark) => mark.type === 'link')?.attrs?.href,
              href
            );
            assert(!run.marks?.some((mark) => mark.type === 'code'));
          }
          assert.deepEqual(
            runs.find((run) => run.text === 'PlainCode')?.marks,
            [{ type: 'code' }]
          );
          if (sourceKind === 'mixed-icon-body')
            assert(JSON.stringify(content).includes('Actual body sentinel'));
          assert(
            JSON.stringify(documents.get(record.id)!.getObject()).includes(
              'Row body sentinel'
            )
          );
          const before = {
            mutations,
            uploads,
            content: JSON.stringify(content),
          };
          assert.equal(await applyPlan(db, client, archive, 2, () => false), 0);
          await verifyPlan(db, client, target, plan.rootId);
          assert.deepEqual(
            {
              mutations,
              uploads,
              content: JSON.stringify(documents.get(parent.id)!.getObject()),
            },
            before
          );
        }
      )
    );
  }
});

test('image icons of Callouts are uploaded once and survive a stop at every step', async (t) => {
  const callout = (text: string, icon: string) =>
    `<aside class="callout" data-notion-callout=""><div><img class="icon" src="${icon}"></div><div><p>${text}</p></div></aside>`;
  const first = 'First ' + 'a'.repeat(32) + '.html';
  const second = 'Second ' + 'b'.repeat(32) + '.html';
  const zip = new Zip();
  for (const [path, content] of Object.entries({
    [first]:
      callout('One', 'icons/lamp.png') +
      callout('Two', 'icons/lamp.png') +
      callout('Away', 'https://example.invalid/lamp.png') +
      callout('Refused', 'icons/broken.png'),
    [second]:
      callout('Same bytes', 'copy/lamp.png') +
      callout('Gone', 'icons/gone.png') +
      callout('Drawing', 'icons/lamp.svg'),
    'icons/lamp.png': 'lamp',
    'copy/lamp.png': 'lamp',
    'icons/broken.png': 'broken',
    'icons/lamp.svg': '<svg/>',
  }))
    zip.addFile(path, Buffer.from(content));
  const avatar = '01jhzbza2kpyfc2qerwxx8vm06av';
  const target = {
    apiUrl: 'http://localhost',
    workspaceId: 'workspace',
    userId: 'user',
    parentId: 'parent',
  };

  // The run is ended after each number of operations and started again.
  for (const step of [1, 2, 100]) {
    const output = await mkdtemp(join(tmpdir(), 'notion-callout-icon-'));
    t.after(() => rm(output, { recursive: true, force: true }));
    const path = join(output, 'source.zip');
    zip.writeZip(path);
    const saved = new Map<string, ReturnType<typeof attributes>>();
    const documents = new Map<string, YDoc>();
    const uploads: string[] = [];
    const client = {
      target,
      rateLimitWaits: 0,
      rateLimitWaitMs: 0,
      async uploadIcon(file: ArchiveFile) {
        let bytes = '';
        for await (const chunk of await file.stream()) bytes += chunk;
        uploads.push(bytes);
        if (bytes === 'broken') throw new HttpError('Unreadable', 400);
        return avatar;
      },
      async mutate(input: Mutation[]) {
        for (const mutation of input) {
          if (mutation.type === 'node.create')
            saved.set(
              mutation.data.nodeId,
              new YDoc(mutation.data.data).getObject()
            );
          else if (mutation.type === 'document.update') {
            const id = mutation.data.documentId;
            const doc = documents.get(id) ?? new YDoc();
            doc.applyUpdate(mutation.data.data);
            documents.set(id, doc);
          }
        }
        return input.map(({ id }) => ({ id, status: 200 }));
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
            .filter(([, attrs]) => attrs.parentId === id)
            .map(([child]) => ({ id: child })),
        } as unknown as PageExportSnapshot;
      },
    } as unknown as Parameters<typeof applyPlan>[1];
    const run = (task: (args: Parameters<typeof applyPlan>) => Promise<void>) =>
      withCheckpoint(output, (db) =>
        withArchive(
          path,
          output,
          { maxEntries: 100, maxExpandedBytes: 1024 ** 2 },
          (archive) => task([db, client, archive, 1, () => false, step])
        )
      );
    await run(async ([db, , archive]) => {
      const plan = await buildPlan(db, archive, 'Icons');
      assert.equal(plan.attachments, 0);
      assert.equal(plan.unassignedExportAttachments, undefined);
      assert.deepEqual(
        plan.calloutDifferences?.map(({ path, code }) => [path, code]),
        [
          [first, 'callout-icon'],
          [second, 'callout-icon'],
          [second, 'callout-icon'],
        ]
      );
    });
    let rounds = 0;
    for (let done = 1; done; rounds++) {
      assert(rounds < 50, 'The import does not end.');
      // Each round opens the checkpoint again, as a new process does.
      await run(async (args) => {
        done = await applyPlan(...args);
      });
    }
    if (step === 1) assert(rounds > 5);
    assert.deepEqual(uploads.toSorted(), ['broken', 'lamp']);

    await run(async ([db]) => {
      const summary = meta<PlanSummary>(db, 'summary')!;
      assert.equal(
        summary.calloutDifferences?.filter(({ path }) => path === first).length,
        2
      );
      const verified = await verifyPlan(db, client, target, summary.rootId);
      assert.equal(verified.editedBodies?.length ?? 0, 0);
      const nodes = db.prepare('SELECT * FROM nodes').all() as PlannedNode[];
      const icons = (path: string) => {
        const { id } = nodes.find((node) => node.path === path)!;
        const { blocks } = documents.get(id)!.getObject() as {
          blocks: Record<
            string,
            {
              index: string;
              parentId: string;
              attrs?: { container?: boolean; icon?: string };
              content?: { text: string }[];
            }
          >;
        };
        assert(!JSON.stringify(blocks).includes('importIconPath'));
        return Object.fromEntries(
          Object.entries(blocks)
            .filter(([, block]) => block.attrs?.container)
            .map(([box, { attrs }]) => [
              Object.values(blocks).find(({ parentId }) => parentId === box)!
                .content![0]!.text,
              attrs!.icon ?? null,
            ])
        );
      };
      assert.deepEqual(icons(first), {
        One: avatar,
        Two: avatar,
        Away: null,
        Refused: null,
      });
      assert.deepEqual(icons(second), {
        'Same bytes': avatar,
        Gone: null,
        Drawing: null,
      });
      // An icon that is changed at the destination is found.
      const { id } = nodes.find((node) => node.path === second)!;
      const kept = documents.get(id)!;
      const changed = new YDoc(kept.getState());
      const content = structuredClone(changed.getObject()) as RichTextContent;
      for (const block of Object.values(content.blocks))
        if (block.attrs?.icon === avatar) block.attrs.icon = null;
      changed.update(richTextContentSchema, content);
      documents.set(id, changed);
      await assert.rejects(() =>
        verifyPlan(db, client, target, summary.rootId)
      );
      documents.set(id, kept);
    });
  }
});
