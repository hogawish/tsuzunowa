import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  generateId,
  IdType,
  notionRepairFollowupResultSchema,
  type Block,
  type DatabaseViewAttributes,
  type NodeAttributes,
  type NotionRepairFollowupInput,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { createDocument } from '@colanode/server/lib/documents';
import { createNode, fetchNodeUpdates } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(() => app.ready());
afterAll(() => app.close());

async function fixture(ownInline = false) {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const { token } = await createDevice({ accountId: account.id });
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
    const res = await send('apply', { candidate, approval });
    expect(res.statusCode, res.body).toBe(200);
    return notionRepairFollowupResultSchema.parse(res.json()).status;
  };
  const saved = async (id: string) => {
    const row = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const ydoc = new YDoc();
    for (const update of await fetchNodeUpdates(id))
      ydoc.applyUpdate(update.data);
    return {
      stored: row.attributes as DatabaseViewAttributes,
      collaborative: ydoc.getObject<DatabaseViewAttributes>(),
    };
  };

  // A database with the view it owns, a view made for a page's embedded
  // block, and the page that shows it.
  const databaseId = await node(IdType.Database, {
    type: 'database',
    parentId: rootId,
    name: 'Tasks',
    fields: {},
  });
  const view = (name: string, index: string, inline = false) =>
    node(IdType.DatabaseView, {
      type: 'database_view',
      parentId: databaseId,
      layout: 'table',
      name,
      index,
      ...(inline && { inline: true }),
    });
  const ownView = await view('Imported table', 'a0', ownInline);
  const embeddedView = await view('Imported view 1', 'a1');
  const otherEmbeddedView = await view('Imported view 2', 'a2');
  const pageId = await node(IdType.Page, {
    type: 'page',
    parentId: rootId,
    name: 'Rigging',
  });
  const embed = (viewId: string, index: string): Block => ({
    type: 'database',
    id: generateId(IdType.Block),
    parentId: pageId,
    index,
    attrs: {
      inline: true,
      sourceDatabaseId: databaseId,
      sourceViewId: viewId,
    },
  });
  const blocks = [embed(embeddedView, 'a0'), embed(otherEmbeddedView, 'a1')];
  const blockOf = new Map([
    [embeddedView, blocks[0]!.id],
    [otherEmbeddedView, blocks[1]!.id],
  ]);
  await createDocument({
    ...scope,
    nodeId: pageId,
    content: {
      type: 'rich_text',
      blocks: Object.fromEntries(blocks.map((block) => [block.id, block])),
    },
  });

  // A view the page does not embed is named with the first block, which is
  // how the server comes to see that the block does not show it.
  const candidate = (...viewIds: string[]): NotionRepairFollowupInput => ({
    kind: 'inline-views',
    views: viewIds.map((viewId) => ({
      pageId,
      blockId: blockOf.get(viewId) ?? blocks[0]!.id,
      viewId,
      databaseId,
    })),
  });

  return {
    ...scope,
    preview,
    send,
    apply,
    saved,
    candidate,
    databaseId,
    ownView,
    embeddedView,
    otherEmbeddedView,
    pageId,
    blocks,
  };
}

describe('Marking the views that exist for a page embed', () => {
  it('marks the embedded view, leaves the database its own, and settles', async () => {
    const f = await fixture();
    const candidate = f.candidate(f.embeddedView);

    const previewed = await f.preview(candidate);
    expect(previewed.status).toBe('ready');
    expect(previewed.details).toMatchObject({
      pages: 1,
      selected: 1,
      toMark: 1,
      alreadyMarked: 0,
    });
    expect(await f.apply(candidate, previewed.approval)).toBe('applied');

    const marked = await f.saved(f.embeddedView);
    expect(marked.stored.inline).toBe(true);
    // The mark has to reach the collaborative state as well, or the next
    // client write puts the view back in everyone's tabs.
    expect(marked.collaborative.inline).toBe(true);
    expect(marked.collaborative.name).toBe('Imported view 1');

    const own = await f.saved(f.ownView);
    expect(own.stored.inline).toBeUndefined();

    const again = await f.preview(candidate);
    expect(again.status).toBe('already-applied');
    expect(again.details).toMatchObject({ toMark: 0, alreadyMarked: 1 });
  });

  it('refuses a view the named block does not show', async () => {
    const f = await fixture();

    const previewed = await f.preview(f.candidate(f.ownView));
    expect(previewed.status).toBe('blocked');
    expect(previewed.details.reason).toBe('unverified-views');
    expect(previewed.details).toMatchObject({
      refused: 1,
      refusedByReason: { 'block-does-not-show-view': 1 },
      marked: 0,
    });
    expect(previewed.details.refusedViews).toEqual([
      { viewId: f.ownView, reason: 'block-does-not-show-view' },
    ]);
    expect((await f.saved(f.ownView)).stored.inline).toBeUndefined();
  });

  it('leaves a view somebody else made alone, however it is embedded', async () => {
    const f = await fixture();
    await sql`update nodes set created_by = ${generateId(
      IdType.User
    )} where id = ${f.embeddedView}`.execute(database);

    const previewed = await f.preview(f.candidate(f.embeddedView));
    expect(previewed.status).toBe('blocked');
    // A repair run under another account refuses everything for this one
    // reason. The preview has to say so in its own right.
    expect(previewed.details.reason).toBe('views-made-by-somebody-else');
    expect(previewed.details).toMatchObject({
      selected: 1,
      madeBySomebodyElse: 1,
      refusedByReason: { 'made-by-somebody-else': 1 },
      marked: 0,
    });
    expect(previewed.details.refusedViews).toEqual([
      { viewId: f.embeddedView, reason: 'made-by-somebody-else' },
    ]);
    expect((await f.saved(f.embeddedView)).stored.inline).toBeUndefined();
  });

  it('does not use a source page from a private Space the caller cannot read', async () => {
    const f = await fixture();
    const other = await createAccount();
    const otherUser = await createUser({
      account: other,
      workspaceId: f.workspaceId,
      role: 'collaborator',
    });
    const scope = { workspaceId: f.workspaceId, userId: otherUser.id };
    const privateRoot = await createSpaceNode(scope);
    const pageId = generateId(IdType.Page);
    expect(
      await createNode({
        ...scope,
        nodeId: pageId,
        rootId: privateRoot,
        attributes: {
          type: 'page',
          parentId: privateRoot,
          name: 'Private source',
        },
      })
    ).toBe(true);
    const block = { ...f.blocks[0]!, parentId: pageId };
    await createDocument({
      ...scope,
      nodeId: pageId,
      content: { type: 'rich_text', blocks: { [block.id]: block } },
    });
    const candidate = {
      kind: 'inline-views',
      views: [
        {
          pageId,
          blockId: block.id,
          viewId: f.embeddedView,
          databaseId: f.databaseId,
        },
      ],
    };
    const response = await f.send('preview', candidate);
    expect(response.statusCode).toBe(403);
    expect((await f.saved(f.embeddedView)).stored.inline).toBeUndefined();
  });

  it('requires a fresh preview when the source document revision changes', async () => {
    const f = await fixture();
    const candidate = f.candidate(f.embeddedView);
    const preview = await f.preview(candidate);
    expect(preview.status).toBe('ready');
    await sql`update documents set revision = revision + 1 where id = ${f.pageId}`.execute(
      database
    );
    const response = await f.send('apply', {
      candidate,
      approval: preview.approval,
    });
    expect(response.statusCode).toBe(409);
    expect((await f.saved(f.embeddedView)).stored.inline).toBeUndefined();
  });

  it('keeps an ordinary database tab when a batch would hide all remaining tabs', async () => {
    const f = await fixture(true);
    const candidate = f.candidate(f.embeddedView, f.otherEmbeddedView);
    const preview = await f.preview(candidate);
    expect(preview.status).toBe('blocked');
    expect(preview.details).toMatchObject({
      refusedByReason: { 'last-database-view': 2 },
      marked: 0,
    });
    expect((await f.saved(f.embeddedView)).stored.inline).toBeUndefined();
    expect((await f.saved(f.otherEmbeddedView)).stored.inline).toBeUndefined();
  });

  it('marks nothing in a batch that holds one view it cannot verify', async () => {
    const f = await fixture();
    await sql`update nodes set created_by = ${generateId(
      IdType.User
    )} where id = ${f.otherEmbeddedView}`.execute(database);

    const previewed = await f.preview(
      f.candidate(f.embeddedView, f.otherEmbeddedView)
    );
    expect(previewed.status).toBe('blocked');
    expect(previewed.details).toMatchObject({
      selected: 2,
      // One view was ready to mark, and it is left alone with the other.
      toMark: 1,
      marked: 0,
      refused: 1,
      madeBySomebodyElse: 1,
    });
    expect(previewed.approval).toBeUndefined();
    expect((await f.saved(f.embeddedView)).stored.inline).toBeUndefined();
    expect((await f.saved(f.otherEmbeddedView)).stored.inline).toBeUndefined();
  });
});
