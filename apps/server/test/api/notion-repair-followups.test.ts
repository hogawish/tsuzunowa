import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  MutationStatus,
  getNodeModel,
  notionRepairFollowupResultSchema,
  richTextContentSchema,
  type Block,
  type NodeAttributes,
  type NotionRepairFollowupInput,
  type RichTextContent,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import {
  createNode,
  fetchNodeTree,
  fetchNodeUpdates,
  persistNodeCreation,
  updateNode,
} from '@colanode/server/lib/nodes';
import * as nodeWrites from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createFileNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(() => app.ready());
afterAll(() => app.close());

async function fixture() {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const { token } = await createDevice({ accountId: account.id });
  const reader = await createDevice({ accountId: account.id });
  const scope = { workspaceId: workspace.id, userId: user.id };
  const rootId = await createSpaceNode(scope);
  const base = '/client/v1/workspaces/' + workspace.id;
  const node = async (type: IdType, attributes: NodeAttributes) => {
    const nodeId = generateId(type);
    expect(await createNode({ ...scope, nodeId, rootId, attributes })).toBe(
      true
    );
    return nodeId;
  };
  const send = (phase: 'preview' | 'apply', payload: object) =>
    app.inject({
      method: 'POST',
      url: base + '/notion-repairs/followup/' + phase,
      headers: buildAuthHeader(token),
      payload,
    });
  const preview = async (candidate: NotionRepairFollowupInput) => {
    const res = await send('preview', candidate);
    expect(res.statusCode, res.body).toBe(200);
    return notionRepairFollowupResultSchema.parse(res.json());
  };
  const apply = async (
    candidate: NotionRepairFollowupInput,
    approval?: string
  ) => {
    expect(approval).toMatch(/^[a-f0-9]{64}$/);
    const res = await send('apply', { candidate, approval });
    expect(res.statusCode, res.body).toBe(200);
    return notionRepairFollowupResultSchema.parse(res.json()).status;
  };
  const document = (id: string) =>
    database
      .selectFrom('documents')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
  const saved = (id: string) =>
    database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
  const snapshot = (id: string) =>
    app.inject({
      method: 'GET',
      url: base + '/bodies/' + id + '/snapshot?view=content',
      headers: buildAuthHeader(reader.token),
    });
  const makeBody = async (nodeId: string, blocks: Block[]) => {
    const content: RichTextContent = {
      type: 'rich_text',
      blocks: Object.fromEntries(blocks.map((block) => [block.id, block])),
    };
    await createDocument({ ...scope, nodeId, content });
    return content;
  };
  return {
    ...scope,
    rootId,
    node,
    send,
    preview,
    apply,
    document,
    saved,
    snapshot,
    makeBody,
    base,
    token,
  };
}

const paragraph = (parentId: string, text: string): Block => ({
  type: 'paragraph',
  id: generateId(IdType.Block),
  parentId,
  index: 'a0',
  content: [{ type: 'text', text }],
});

async function waitForHierarchyLock(queryContains: string) {
  await vi.waitFor(
    async () => {
      const { rows } = await sql<{ waiting: boolean }>`
      select exists (
        select 1 from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid()
          and wait_event_type = 'Lock' and strpos(lower(query), ${queryContains}) > 0
      ) as waiting
    `.execute(database);
      expect(rows[0]?.waiting).toBe(true);
    },
    { timeout: 5000 }
  );
}

async function parentRepairFixture() {
  const f = await fixture();
  const parent = (name: string, parentId = f.rootId) =>
    f.node(IdType.Page, { type: 'page', name, parentId });
  const oldParent = await parent('Unresolved');
  const target = await parent('Correct parent');
  const page = await parent('Moving page', oldParent);
  const existingChild = await parent('Existing child', page);
  const candidate = {
    kind: 'parent',
    nodeId: page,
    originalParentId: oldParent,
    parentId: target,
  } as const;
  const newChild = (name: string) => ({
    workspaceId: f.workspaceId,
    userId: f.userId,
    rootId: f.rootId,
    nodeId: generateId(IdType.Page),
    attributes: { type: 'page' as const, name, parentId: existingChild },
  });
  return { f, oldParent, target, page, existingChild, candidate, newChild };
}

describe('Notion ZIP follow-up repairs', () => {
  it('keeps both bodies, verifies original attachment links and replays without a duplicate write', async () => {
    const f = await fixture();
    const page = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Unattached Notion body',
    });
    const db = await f.node(IdType.Database, {
      type: 'database',
      parentId: f.rootId,
      name: 'Destination',
      fields: {},
    });
    const row = await f.node(IdType.Record, {
      type: 'record',
      parentId: db,
      databaseId: db,
      name: 'A',
      fields: {},
    });
    const file = await createFileNode({ ...f, parentId: page, size: 10 });
    const fileBlock = generateId(IdType.Block);
    const source = await f.makeBody(page, [
      paragraph(page, 'Imported paragraph'),
      {
        type: 'file',
        id: fileBlock,
        parentId: page,
        index: 'a1',
        attrs: { id: file },
      },
    ]);
    const existing = paragraph(row, 'Keep current record text');
    await f.makeBody(row, [existing]);
    const prior = await f.document(row);
    const sourcePrior = await f.document(page);
    const filePrior = await f.saved(file);
    const candidate = {
      kind: 'row-body',
      sourcePageId: page,
      targetRecordId: row,
      targetDatabaseId: db,
      mode: 'fill-empty',
    } as const;
    expect(await f.preview(candidate)).toMatchObject({
      status: 'blocked',
      details: { reason: 'record-already-has-a-body' },
    });
    const append = { ...candidate, mode: 'append' } as const;
    const plan = await f.preview(append);
    expect(plan.status).toBe('ready');
    expect(plan.details.sourceBody).toEqual(source);
    expect(await f.document(row)).toEqual(prior);
    expect(await f.apply(append, plan.approval)).toBe('applied');

    const other = await f.snapshot(row);
    expect(other.statusCode, other.body).toBe(200);
    const saved = richTextContentSchema.parse(other.json().content);
    expect(saved.blocks[existing.id]).toEqual(existing);
    expect(JSON.stringify(saved)).toContain('Imported paragraph');
    expect(JSON.stringify(saved)).toContain(
      '/' + f.workspaceId + '/' + page + '#block=' + fileBlock
    );
    expect(Object.keys(saved.blocks)).toHaveLength(3);
    expect(await f.document(page)).toEqual(sourcePrior);
    expect(await f.saved(file)).toEqual(filePrior);
    const after = await f.document(row);
    expect(await f.preview(append)).toMatchObject({
      status: 'already-applied',
      operationId: plan.operationId,
    });
    expect(await f.apply(append, plan.approval)).toBe('already-applied');
    expect(await f.document(row)).toEqual(after);
  });

  it('blocks an unapproved change in target state and a different sharing scope', async () => {
    const f = await fixture();
    const page = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Independent',
    });
    await f.makeBody(page, [paragraph(page, 'Original')]);
    const db = await f.node(IdType.Database, {
      type: 'database',
      parentId: f.rootId,
      name: 'DB',
      fields: {},
    });
    const row = await f.node(IdType.Record, {
      type: 'record',
      parentId: db,
      databaseId: db,
      name: 'A',
      fields: {},
    });
    const candidate = {
      kind: 'row-body',
      sourcePageId: page,
      targetRecordId: row,
      targetDatabaseId: db,
      mode: 'append',
    } as const;
    const plan = await f.preview(candidate);
    expect(plan.status).toBe('ready');
    await f.makeBody(row, [paragraph(row, 'Newer text')]);
    const current = await f.document(row);
    const stale = await f.send('apply', { candidate, approval: plan.approval });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(await f.document(row)).toEqual(current);

    const setLocked = (locked: boolean) =>
      updateNode({
        ...f,
        nodeId: row,
        updater: (attrs) =>
          attrs.type === 'record' ? { ...attrs, locked } : attrs,
      });
    const next = await f.preview(candidate);
    expect(next.status).toBe('ready');
    expect(await setLocked(true)).toBe(true);
    const locked = await f.send('apply', {
      candidate,
      approval: next.approval,
    });
    expect(locked.statusCode, locked.body).toBe(403);
    expect(await f.document(row)).toEqual(current);
    expect(await setLocked(false)).toBe(true);

    await database
      .insertInto('page_shares')
      .values({ page_id: page, viewer_id: f.userId, role: 'viewer' })
      .execute();
    expect(await f.preview(candidate)).toMatchObject({
      status: 'blocked',
      details: { reason: 'different-access-scope' },
    });
  });

  it('checks live write permissions again before committing a prepared repair', async () => {
    const f = await fixture();
    const page = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Independent',
    });
    await f.makeBody(page, [paragraph(page, 'Approved while editor')]);
    const db = await f.node(IdType.Database, {
      type: 'database',
      parentId: f.rootId,
      name: 'DB',
      fields: {},
    });
    const row = await f.node(IdType.Record, {
      type: 'record',
      parentId: db,
      databaseId: db,
      name: 'A',
      fields: {},
    });
    const candidate = {
      kind: 'row-body',
      sourcePageId: page,
      targetRecordId: row,
      targetDatabaseId: db,
      mode: 'append',
    } as const;
    // Collaborators can edit a record they created, so model a lost root grant.
    const prepared = await f.preview(candidate);
    expect(prepared.status).toBe('ready');
    expect(
      await updateNode({
        ...f,
        nodeId: f.rootId,
        updater: (attrs) =>
          attrs.type === 'space' ? { ...attrs, collaborators: {} } : attrs,
      })
    ).toBe(true);
    const denied = await f.send('apply', {
      candidate,
      approval: prepared.approval,
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(await f.document(row)).toBeUndefined();
  });

  it('moves a selected subtree, keeps its documents and rebuilds descendant paths', async () => {
    const f = await fixture();
    const oldParent = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Unresolved',
    });
    const parent = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Correct parent',
    });
    const page = await f.node(IdType.Page, {
      type: 'page',
      parentId: oldParent,
      name: 'Recovered',
    });
    const child = await f.node(IdType.Page, {
      type: 'page',
      parentId: page,
      name: 'Descendant',
    });
    const sibling = await f.node(IdType.Page, {
      type: 'page',
      parentId: oldParent,
      name: 'Keep here',
    });
    await f.makeBody(child, [paragraph(child, 'Keep descendant document')]);
    const before = await f.saved(page);
    const childBefore = await f.document(child);
    const siblingBefore = await f.saved(sibling);
    const candidate = {
      kind: 'parent',
      nodeId: page,
      originalParentId: oldParent,
      parentId: parent,
    } as const;
    const cycle = await f.preview({ ...candidate, parentId: child });
    expect(cycle).toMatchObject({
      status: 'blocked',
      details: { reason: 'cycle' },
    });

    await database
      .insertInto('page_shares')
      .values({ page_id: parent, viewer_id: f.userId, role: 'viewer' })
      .execute();
    expect(await f.preview(candidate)).toMatchObject({
      status: 'blocked',
      details: { reason: 'inherited-access-changes' },
    });
    await database
      .deleteFrom('page_shares')
      .where('page_id', '=', parent)
      .execute();
    const plan = await f.preview(candidate);
    expect(plan).toMatchObject({
      status: 'ready',
      details: { access: 'unchanged', subtreeCount: 2 },
    });
    expect(await f.saved(page)).toEqual(before);
    expect(await f.apply(candidate, plan.approval)).toBe('applied');
    expect((await fetchNodeTree(child)).map((node) => node.id)).toEqual([
      f.rootId,
      parent,
      page,
      child,
    ]);
    expect(await f.document(child)).toEqual(childBefore);
    expect(await f.saved(sibling)).toEqual(siblingBefore);
    const after = await f.saved(page);
    expect(after.parent_id).toBe(parent);
    expect(await f.preview(candidate)).toMatchObject({
      status: 'already-applied',
    });
    expect(await f.apply(candidate, plan.approval)).toBe('already-applied');
    expect(await f.saved(page)).toEqual(after);
  });

  it('moves a database to its Space without changing its rows, view, relation or attachment', async () => {
    const f = await fixture();
    const wrapper = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Notion import',
    });
    const related = await f.node(IdType.Database, {
      type: 'database',
      parentId: f.rootId,
      name: 'Related',
      fields: {},
    });
    const fieldId = generateId(IdType.Field);
    const db = await f.node(IdType.Database, {
      type: 'database',
      parentId: wrapper,
      name: 'Tasks',
      fields: {
        [fieldId]: {
          id: fieldId,
          type: 'relation',
          name: 'Related',
          index: 'a0',
          databaseId: related,
        },
      },
    });
    const row = await f.node(IdType.Record, {
      type: 'record',
      parentId: db,
      databaseId: db,
      name: 'Row',
      fields: {},
    });
    const view = await f.node(IdType.DatabaseView, {
      type: 'database_view',
      parentId: db,
      layout: 'table',
      name: 'Default',
      index: 'a0',
      recordIds: [row],
    });
    const referencePage = await f.node(IdType.Page, {
      type: 'page',
      parentId: f.rootId,
      name: 'Linked tasks',
    });
    await f.makeBody(referencePage, [
      {
        type: 'database',
        id: generateId(IdType.Block),
        parentId: referencePage,
        index: 'a0',
        attrs: {
          id: db,
          inline: true,
          sourceDatabaseId: db,
          sourceViewId: view,
        },
      },
    ]);
    const file = await createFileNode({ ...f, parentId: row, size: 10 });
    await f.makeBody(row, [
      paragraph(row, 'Retained record body'),
      {
        type: 'file',
        id: generateId(IdType.Block),
        parentId: row,
        index: 'a1',
        attrs: { id: file },
      },
    ]);
    const before = await f.saved(db);
    const childrenBefore = await Promise.all(
      [row, view, file, related, wrapper].map(f.saved)
    );
    const bodyBefore = await f.document(row);
    const referenceBefore = await f.document(referencePage);
    const candidate = {
      kind: 'parent',
      nodeId: db,
      originalParentId: wrapper,
      parentId: f.rootId,
    } as const;

    // An old or crafted generic update cannot bypass the move authorization
    // and leave descendant paths pointing to the old wrapper.
    const ydoc = new YDoc();
    for (const update of await fetchNodeUpdates(db))
      ydoc.applyUpdate(update.data);
    const staleClient = new YDoc(ydoc.getState());
    const delta = ydoc.update(getNodeModel('database').attributesSchema, {
      ...before.attributes,
      parentId: f.rootId,
    });
    expect(delta).not.toBeNull();
    const createdAt = new Date().toISOString();
    const rejected = await app.inject({
      method: 'POST',
      url: f.base + '/mutations',
      headers: buildAuthHeader(f.token),
      payload: {
        mutations: [
          {
            type: 'node.update',
            id: generateId(IdType.Mutation),
            createdAt,
            data: {
              nodeId: db,
              updateId: generateId(IdType.Update),
              createdAt,
              data: encodeState(delta!),
            },
          },
        ],
      },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().results[0].status).toBe(MutationStatus.FORBIDDEN);
    expect(await f.saved(db)).toEqual(before);

    const preview = await f.preview(candidate);
    expect(preview.status).toBe('ready');
    expect(await f.apply(candidate, preview.approval)).toBe('applied');
    expect((await f.saved(db)).parent_id).toBe(f.rootId);
    expect((await f.saved(db)).attributes).toEqual({
      ...before.attributes,
      parentId: f.rootId,
    });
    expect(
      await Promise.all([row, view, file, related, wrapper].map(f.saved))
    ).toEqual(childrenBefore);
    expect(await f.document(row)).toEqual(bodyBefore);
    expect(await f.document(referencePage)).toEqual(referenceBefore);
    expect((await fetchNodeTree(file)).map((n) => n.id)).toEqual([
      f.rootId,
      db,
      row,
      file,
    ]);
    expect(await f.apply(candidate, preview.approval)).toBe('already-applied');
    expect((await f.snapshot(row)).statusCode).toBe(200);

    // A client which has not yet received the move can still rename the
    // database. Its name-only CRDT update must keep the authoritative parent.
    const rename = staleClient.update(
      getNodeModel('database').attributesSchema,
      {
        ...before.attributes,
        name: 'Renamed while offline',
      }
    );
    expect(rename).not.toBeNull();
    const changed = await app.inject({
      method: 'POST',
      url: f.base + '/mutations',
      headers: buildAuthHeader(f.token),
      payload: {
        mutations: [
          {
            type: 'node.update',
            id: generateId(IdType.Mutation),
            createdAt,
            data: {
              nodeId: db,
              updateId: generateId(IdType.Update),
              createdAt,
              data: encodeState(rename!),
            },
          },
        ],
      },
    });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().results[0].status).toBe(MutationStatus.OK);
    expect((await f.saved(db)).attributes).toEqual({
      ...before.attributes,
      parentId: f.rootId,
      name: 'Renamed while offline',
    });
  });

  it('lists eligible same-Space destinations and rejects stale move approvals after a return move', async () => {
    const { f, oldParent, target, page, existingChild, candidate } =
      await parentRepairFixture();
    const list = (parentId: string) =>
      app.inject({
        method: 'GET',
        url: f.base + '/notion-repairs/followup/move-destinations',
        query: { nodeId: page, parentId },
        headers: buildAuthHeader(f.token),
      });
    const root = await list(f.rootId);
    expect(root.statusCode, root.body).toBe(200);
    expect(root.json().items.map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining([oldParent, target])
    );
    const original = await list(oldParent);
    expect(original.statusCode, original.body).toBe(200);
    expect(original.json().items).toEqual([]);
    expect((await list(page)).statusCode).toBe(403);
    expect((await list(existingChild)).statusCode).toBe(403);
    // Another Space is a destination only for someone who manages both.
    const otherRoot = await createSpaceNode(f);
    const other = await list(otherRoot);
    expect(other.statusCode, other.body).toBe(200);
    expect(other.json().items).toEqual([]);
    await updateNode({
      nodeId: otherRoot,
      workspaceId: f.workspaceId,
      userId: f.userId,
      updater: (space) => {
        if (space.type === 'space') space.collaborators[f.userId] = 'editor';
        return space;
      },
    });
    expect((await list(otherRoot)).statusCode).toBe(403);

    const first = await f.preview(candidate);
    expect(await f.apply(candidate, first.approval)).toBe('applied');
    const back = {
      ...candidate,
      originalParentId: target,
      parentId: oldParent,
    };
    const reverse = await f.preview(back);
    expect(await f.apply(back, reverse.approval)).toBe('applied');
    const before = await f.saved(page);
    const stale = await f.send('apply', {
      candidate,
      approval: first.approval,
    });
    expect(stale.statusCode).toBe(409);
    expect(await f.saved(page)).toEqual(before);
    expect((await fetchNodeTree(existingChild)).map((node) => node.id)).toEqual(
      [f.rootId, oldParent, page, existingChild]
    );
  });

  it('requires a fresh parent preview when a child commits before a waiting move', async () => {
    const { f, oldParent, target, page, existingChild, candidate, newChild } =
      await parentRepairFixture();
    const plan = await f.preview(candidate);
    const child = newChild('New child');
    const inserted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const creation = database.transaction().execute(async (trx) => {
      expect(await persistNodeCreation(trx, child)).toBeTruthy();
      inserted.resolve();
      await release.promise;
    });
    await Promise.race([inserted.promise, creation]);
    const moving = f.send('apply', { candidate, approval: plan.approval });
    try {
      await waitForHierarchyLock('for no key update');
    } finally {
      release.resolve();
      await creation;
    }
    const rejected = await moving;
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(rejected.json().message).toMatch(/preview is stale/i);
    expect((await fetchNodeTree(child.nodeId)).map((node) => node.id)).toEqual([
      f.rootId,
      oldParent,
      page,
      existingChild,
      child.nodeId,
    ]);

    const fresh = await f.preview(candidate);
    expect(fresh.details.subtreeCount).toBe(3);
    expect(await f.apply(candidate, fresh.approval)).toBe('applied');
    expect((await fetchNodeTree(child.nodeId)).map((node) => node.id)).toEqual([
      f.rootId,
      target,
      page,
      existingChild,
      child.nodeId,
    ]);
  }, 15000);

  it('uses new paths for a child waiting on a move and rejects an older fixed snapshot', async () => {
    const { f, target, page, existingChild, candidate, newChild } =
      await parentRepairFixture();
    const plan = await f.preview(candidate);
    const moved = Promise.withResolvers<void>();
    const finishMove = Promise.withResolvers<void>();
    const snapshotReady = Promise.withResolvers<void>();
    const startStaleInsert = Promise.withResolvers<void>();
    const staleChild = newChild('Fixed snapshot child');
    const stale = database
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        await sql`select count(*)::int from nodes`.execute(trx);
        snapshotReady.resolve();
        await startStaleInsert.promise;
        await persistNodeCreation(trx, staleChild);
      })
      .then(
        () => null,
        (error) => error as { code?: string }
      );

    await snapshotReady.promise;
    const realUpdate = nodeWrites.persistNodeUpdate;
    const pause = vi
      .spyOn(nodeWrites, 'persistNodeUpdate')
      .mockImplementationOnce(async (...args) => {
        moved.resolve();
        await finishMove.promise;
        return realUpdate(...args);
      });
    const moving = f.send('apply', { candidate, approval: plan.approval });
    const child = newChild('Waiting child');
    let creating: Promise<boolean>;

    try {
      const reached = await Promise.race([
        moved.promise.then(() => true),
        moving.then(() => false),
      ]);
      expect(reached, 'The repair did not reach the move checkpoint.').toBe(
        true
      );
      creating = createNode(child);
      await waitForHierarchyLock('insert into "node_updates"');
    } finally {
      startStaleInsert.resolve();
      finishMove.resolve();
      pause.mockRestore();
    }
    const response = await moving;
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().status).toBe('applied');
    expect(await creating).toBe(true);
    expect(BigInt((await f.saved(child.nodeId)).revision)).toBeGreaterThan(
      BigInt((await f.saved(page)).revision)
    );
    expect((await stale)?.code).toBe('40001');
    expect(await fetchNodeTree(staleChild.nodeId)).toEqual([]);
    expect((await fetchNodeTree(child.nodeId)).map((node) => node.id)).toEqual([
      f.rootId,
      target,
      page,
      existingChild,
      child.nodeId,
    ]);
  }, 15000);

  it('adds a typed column in batches and leaves originals, unselected rows and creation time intact', async () => {
    const f = await fixture();
    const sourceFieldId = generateId(IdType.Field);
    const databaseId = await f.node(IdType.Database, {
      type: 'database',
      parentId: f.rootId,
      name: 'Original',
      fields: {
        [sourceFieldId]: {
          id: sourceFieldId,
          type: 'text',
          name: 'Column',
          index: 'a0',
        },
      },
    });
    const record = (name: string, value: string) =>
      f.node(IdType.Record, {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name,
        fields: { [sourceFieldId]: { type: 'text', value } },
      });
    const first = await record('First', '["Tag A","Tag B"]');
    const ambiguous = await record('Unknown', 'Tag A, Tag B');
    const later = await record('Second', '["Tag B","Tag C"]');
    const before = await f.saved(first);
    const ambiguousBefore = await f.saved(ambiguous);
    const laterBefore = await f.saved(later);
    const candidate = {
      kind: 'column',
      databaseId,
      sourceFieldId,
      fieldType: 'multi_select',
      multiSelectFormat: 'json',
      recordIds: [first, ambiguous],
    } as const;
    const proposed = { ...candidate, recordIds: [...candidate.recordIds] };
    const plan = await f.preview(proposed);
    expect(plan).toMatchObject({
      status: 'ready',
      details: {
        rows: [
          { recordId: first, status: 'convert' },
          {
            recordId: ambiguous,
            status: 'skipped',
            reason: 'unrecognized-value',
          },
        ],
      },
    });
    expect(await f.saved(first)).toEqual(before);
    expect(await f.apply(proposed, plan.approval)).toBe('applied');
    const after = await f.saved(first);
    const attributes = after.attributes;
    if (attributes.type !== 'record') throw new Error('Expected record');
    const typedId = (plan.details.typedField as { id: string }).id;
    expect(attributes.fields[typedId]).toMatchObject({
      type: 'string_array',
      value: [expect.any(String), expect.any(String)],
    });
    expect(attributes.fields[sourceFieldId]).toEqual({
      type: 'text',
      value: '["Tag A","Tag B"]',
    });
    expect(after.created_at).toEqual(before.created_at);
    expect(await f.saved(ambiguous)).toEqual(ambiguousBefore);
    expect(await f.saved(later)).toEqual(laterBefore);
    expect(await f.apply(proposed, plan.approval)).toBe('already-applied');
    expect(await f.saved(first)).toEqual(after);

    const next = { ...candidate, recordIds: [later] };
    const nextPlan = await f.preview(next);
    expect(nextPlan.details.typedField).toMatchObject({ id: typedId });
    expect(await f.apply(next, nextPlan.approval)).toBe('applied');
    const db = (await f.saved(databaseId)).attributes;
    if (db.type !== 'database') throw new Error('Expected database');
    const typed = db.fields[typedId];
    if (typed?.type !== 'multi_select')
      throw new Error('Expected typed column');
    expect(
      Object.values(typed.options ?? {})
        .map((option) => option.name)
        .sort()
    ).toEqual(['Tag A', 'Tag B', 'Tag C']);
  });

  it('supports native select and ISO dates, and keeps ambiguous dates and revised columns out of stale applies', async () => {
    const f = await fixture();
    const sourceFieldId = generateId(IdType.Field);
    const databaseId = await f.node(IdType.Database, {
      type: 'database',
      parentId: f.rootId,
      name: 'Dates',
      fields: {
        [sourceFieldId]: {
          id: sourceFieldId,
          name: 'Input',
          type: 'text',
          index: 'a0',
        },
      },
    });
    const record = (value: string) =>
      f.node(IdType.Record, {
        type: 'record',
        parentId: databaseId,
        databaseId,
        name: value,
        fields: { [sourceFieldId]: { type: 'text', value } },
      });
    const valid = await record('2024-02-29');
    const invalid = await record('2023-02-29');
    const candidate = {
      kind: 'column',
      databaseId,
      sourceFieldId,
      fieldType: 'date',
      recordIds: [valid, invalid],
    } as const;
    const request = { ...candidate, recordIds: [...candidate.recordIds] };
    const stale = await f.preview(request);
    expect(
      await updateNode({
        ...f,
        nodeId: databaseId,
        updater: (attrs) =>
          attrs.type === 'database'
            ? { ...attrs, name: 'Changed since preview' }
            : attrs,
      })
    ).toBe(true);
    const denied = await f.send('apply', {
      candidate: request,
      approval: stale.approval,
    });
    expect(denied.statusCode, denied.body).toBe(409);
    const fresh = await f.preview(request);
    expect(fresh.details.rows).toMatchObject([
      {
        recordId: valid,
        status: 'convert',
        value: { type: 'string', value: '2024-02-29T00:00:00.000Z' },
      },
      { recordId: invalid, status: 'skipped', reason: 'unrecognized-value' },
    ]);
    expect(await f.apply(request, fresh.approval)).toBe('applied');
    expect(await f.preview(request)).toMatchObject({
      status: 'already-applied',
    });
    const select = {
      ...request,
      fieldType: 'select' as const,
      recordIds: [valid],
    };
    const selectPreview = await f.preview(select);
    expect(selectPreview.details.typedField).toMatchObject({ type: 'select' });
    expect(await f.apply(select, selectPreview.approval)).toBe('applied');
  });
});
