import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

import type { Mutation, PageExportSnapshot } from '@colanode/core';
import { YDoc } from '@colanode/crdt';

import type { ArchiveFile } from './archive';
import { attributes } from './checkpoint';
import { applyPlan, verifyPlan } from './transfer';
export async function assertSourceRoundTrip(
  db: DatabaseSync,
  archive: ReadonlyMap<string, ArchiveFile>,
  rootId: string,
  conflict: boolean
) {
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

  if (conflict) {
    await assert.rejects(
      applyPlan(db, client, archive, 2, () => false),
      /conflict/i
    );
    assert.equal(sent, 0);
    return;
  }
  await applyPlan(db, client, archive, 2, () => false);
  await verifyPlan(db, client, target, rootId);
  const before = sent;
  assert.equal(await applyPlan(db, client, archive, 2, () => false), 0);
  assert.equal(sent, before);
}
