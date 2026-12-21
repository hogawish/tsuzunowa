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

async function fixture() {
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
  const view = (name: string, index: string) =>
    node(IdType.DatabaseView, {
      type: 'database_view',
      parentId: databaseId,
      layout: 'table',
      name,
      index,
    });
  const ownView = await view('Imported table', 'a0');
  const embeddedView = await view('Imported view 1', 'a1');
  const pageId = await node(IdType.Page, {
    type: 'page',
    parentId: rootId,
    name: 'Rigging',
  });
  const block: Block = {
    type: 'database',
    id: generateId(IdType.Block),
    parentId: pageId,
    index: 'a0',
    attrs: {
      inline: true,
      sourceDatabaseId: databaseId,
      sourceViewId: embeddedView,
    },
  };
  await createDocument({
    ...scope,
    nodeId: pageId,
    content: {
      type: 'rich_text',
      blocks: { [block.id]: block },
    },
  });

  const candidate = (viewId: string): NotionRepairFollowupInput => ({
    kind: 'inline-views',
    views: [{ pageId, blockId: block.id, viewId, databaseId }],
  });

  return {
    ...scope,
    preview,
    apply,
    saved,
    candidate,
    databaseId,
    ownView,
    embeddedView,
    pageId,
    block,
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
    expect(previewed.details.refused).toEqual([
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
    expect(previewed.details.refused).toEqual([
      { viewId: f.embeddedView, reason: 'made-by-somebody-else' },
    ]);
    expect((await f.saved(f.embeddedView)).stored.inline).toBeUndefined();
  });
});
