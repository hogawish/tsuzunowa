import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  richTextContentSchema,
  type NotionPageComparison,
  type NotionPagePreview,
  type NotionPageOperation,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { NotionRateError } from '@colanode/notion-migration/notion-api';
import { createNotionPageWriter } from '@colanode/notion-migration/page-writer';

import { db, pg } from '../helpers/notion-database';

vi.mock('@colanode/server/data/database', () => ({ database: db }));
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));
vi.mock('@colanode/server/lib/config', () => ({
  config: {
    notionMigration: { encryptionKey: Buffer.alloc(32, 9).toString('base64') },
    chat: { enabled: false },
  },
}));
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: () => ({ debug() {}, error() {}, warn() {} }),
}));
vi.mock('@colanode/server/lib/event-bus', () => ({
  eventBus: { publish: vi.fn(), subscribe: vi.fn() },
}));
vi.mock('@colanode/server/lib/groups', () => ({
  getUserSpaceGroupRoles: async () => ({}),
}));
vi.mock('@colanode/server/lib/chat-policy', () => ({
  chatPolicyAllowsNode: () => sql`true`,
}));
vi.mock('@colanode/server/lib/nodes', () => ({
  mapNode: (row: { id: string; attributes: object }) => ({
    id: row.id,
    ...row.attributes,
  }),
  fetchNodeTree: async (nodeId: string, trx = db) => {
    const node = await trx
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', nodeId)
      .executeTakeFirst();
    if (!node) return [];
    const root = await trx
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', node.root_id)
      .executeTakeFirst();
    return [root, node];
  },
}));
vi.mock('@colanode/server/lib/notion-migrations', () => ({
  sourceApi: async (_c: string, _w: string, guard?: () => Promise<void>) =>
    api(guard),
}));
vi.mock('@colanode/server/lib/notion-read-controls', () => ({
  secretVersion: (value: string) => 'digest/' + value,
  readConnectionIdentity: async () => identity,
  assertNotionUnrestricted: async () => {
    if (provider.blocked) throw Error('blocked');
  },
  probeNotionIdentity: async (token: string) => {
    if (token !== 'synthetic-write') throw Error('invalid');
    return identity;
  },
  controlledNotionApi: (
    _token: string,
    _identity: unknown,
    guard?: () => Promise<void>
  ) => api(guard),
  controlledNotionPageWriter: (
    token: string,
    _identity: unknown,
    guard: () => Promise<void>
  ) =>
    createNotionPageWriter(token, {
      request: write,
      beforeRequest: async () => {
        await provider.beforeWriterGuard?.();
        await guard();
      },
    }),
}));
const { createNotionPageTransfers } =
  await import('@colanode/server/data/migrations/00058-create-notion-page-transfers');
const {
  runNotionPageTransfer: run,
  reconcilePageOperation,
  scanPageOperations,
  cleanExpiredPageCredentials,
} = await import('@colanode/server/lib/notion-page-transfer');
const workspaceId = generateId(IdType.Workspace),
  pageId = generateId(IdType.Page),
  rootId = generateId(IdType.Space),
  userId = generateId(IdType.User),
  accountId = generateId(IdType.Account),
  deviceId = generateId(IdType.Device),
  connectionId = generateId(IdType.Job),
  blockId = generateId(IdType.Block);
const account = { id: accountId, deviceId };
const sourceId = 'a'.repeat(32),
  sourceBlock = 'b'.repeat(32),
  sourceSibling = 'c'.repeat(32);
const identity = {
  bot_id: 'd'.repeat(32),
  external_workspace_id: 'e'.repeat(32),
  credential_key: 'credential/synthetic',
};
const provider: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tree: any[];
  version: number;
  writes: number;
  reads: number;
  loseAck: boolean;
  blocked: boolean;
  beforeRead?: () => Promise<void>;
  beforeWrite?: () => Promise<void>;
  beforeWriterGuard?: () => Promise<void>;
  afterChildrenRead?: () => Promise<void>;
} = {
  tree: [],
  version: 1,
  writes: 0,
  reads: 0,
  loseAck: false,
  blocked: false,
};
const remote = (id: string, text: string) => ({
  object: 'block',
  id,
  type: 'paragraph',
  parent: { type: 'page_id', page_id: sourceId },
  paragraph: { rich_text: [{ type: 'text', text: { content: text } }] },
  has_children: false,
  last_edited_time: 'v1',
});
function api(guard?: () => Promise<void>) {
  return {
    get: async (_path: string) => {
      await guard?.();
      provider.reads++;
      if (provider.beforeRead) {
        const hook = provider.beforeRead;
        provider.beforeRead = undefined;
        await hook();
      }
      return {
        object: 'page',
        id: sourceId,
        last_edited_time: 'v' + provider.version,
        parent: { type: 'workspace' },
        properties: {
          title: { type: 'title', title: [{ plain_text: 'Synthetic page' }] },
        },
      };
    },
    async *paginate(path: string) {
      await guard?.();
      provider.reads++;
      const parent = path.match(/^\/blocks\/([0-9a-f]{32})\/children/)?.[1];
      const entries =
        parent === sourceId
          ? provider.tree
          : findRemote(parent ?? '')?.children;
      if (!entries) throw Error('Unexpected scope');
      yield* structuredClone(entries);
      await provider.afterChildrenRead?.();
    },
  };
}
const write = vi.fn(async (_url: RequestInfo | URL, options?: RequestInit) => {
  await provider.beforeWrite?.();
  provider.writes++;
  const path = String(_url).replace('https://api.notion.com/v1', ''),
    data = JSON.parse(String(options?.body));
  let response;
  if (path.endsWith('/children')) {
    const created = {
      ...data.children[0],
      id: 'f'.repeat(32),
      parent: { type: 'page_id', page_id: sourceId },
      has_children: false,
      last_edited_time: 'v' + (provider.version + 1),
    };
    const at =
      data.position.type === 'start'
        ? 0
        : data.position.type === 'end'
          ? provider.tree.length
          : provider.tree.findIndex(
              (b) => b.id === data.position.after_block.id
            ) + 1;
    provider.tree.splice(at, 0, created);
    response = { results: [created] };
  } else {
    const target = findRemote(path.split('/').at(-1)!);
    if (!target) throw Error('Unknown block');
    target[target.type] = { ...target[target.type], ...data[target.type] };
    response = target;
  }
  provider.version++;
  if (provider.loseAck) {
    provider.loseAck = false;
    throw Error('synthetic response lost');
  }
  return Response.json(response);
});
// The synthetic provider follows owned children only, just like the real reader.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findRemote(id: string, entries: any[] = provider.tree): any {
  for (const entry of entries) {
    if (entry.id === id) return entry;
    const child = findRemote(id, entry.children ?? []);
    if (child) return child;
  }
}
async function setLocalBody(body: RichTextContent) {
  const row = await db
    .selectFrom('documents')
    .selectAll()
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow();
  const ydoc = new YDoc();
  for (const update of await db
    .selectFrom('document_updates')
    .select('data')
    .orderBy('revision')
    .execute())
    ydoc.applyUpdate(update.data);
  const delta = ydoc.update(richTextContentSchema, body)!;
  const { persistDocumentUpdate } =
    await import('@colanode/server/lib/documents');
  await db.transaction().execute((trx) =>
    persistDocumentUpdate(
      trx,
      {
        documentId: pageId,
        workspaceId,
        userId,
        rootId,
        expectedRevision: row.revision,
      },
      delta,
      body
    )
  );
}
beforeAll(async () => {
  await pg.exec(`CREATE TABLE workspaces(id text PRIMARY KEY,status integer);CREATE TABLE accounts(id text PRIMARY KEY,status integer);CREATE TABLE devices(id text PRIMARY KEY,account_id text);CREATE TABLE users(id text PRIMARY KEY,account_id text,workspace_id text,status integer,role text);
    CREATE TABLE nodes(id text PRIMARY KEY,workspace_id text,root_id text,type text,attributes jsonb);
    CREATE TABLE documents(id text PRIMARY KEY,workspace_id text,content jsonb,revision text,created_at timestamptz,created_by text,updated_at timestamptz,updated_by text);
    CREATE TABLE document_updates(id text PRIMARY KEY,document_id text,root_id text,workspace_id text,data bytea,revision bigserial,created_at timestamptz,created_by text,merged_updates jsonb);
    CREATE TABLE notion_connections(id text PRIMARY KEY,workspace_id text,secret text,enabled boolean);
    CREATE TABLE notion_connection_identities(connection_id text PRIMARY KEY,secret_version text,bot_id text,external_workspace_id text,credential_key text);`);
  await createNotionPageTransfers.up(db);
});
beforeEach(async () => {
  await pg.exec(
    'TRUNCATE notion_page_source_leases,notion_page_operations,notion_page_approvals,notion_page_reviews,notion_page_links,notion_connection_identities,notion_connections,document_updates,documents,nodes,users,devices,accounts,workspaces CASCADE'
  );
  await pg.query('INSERT INTO workspaces VALUES ($1,1);', [workspaceId]);
  await pg.query('INSERT INTO accounts VALUES ($1,1)', [accountId]);
  await pg.query('INSERT INTO devices VALUES ($1,$2)', [deviceId, accountId]);
  await pg.query('INSERT INTO users VALUES ($1,$2,$3,1,$4)', [
    userId,
    accountId,
    workspaceId,
    'owner',
  ]);
  await pg.query('INSERT INTO nodes VALUES ($1,$2,$1,$3,$4)', [
    rootId,
    workspaceId,
    'space',
    JSON.stringify({
      type: 'space',
      name: 'Synthetic',
      collaborators: { [userId]: 'admin' },
    }),
  ]);
  await pg.query('INSERT INTO nodes VALUES ($1,$2,$3,$4,$5)', [
    pageId,
    workspaceId,
    rootId,
    'page',
    JSON.stringify({ type: 'page', name: 'Local', parentId: rootId }),
  ]);
  await pg.query('INSERT INTO notion_connections VALUES ($1,$2,$3,true)', [
    connectionId,
    workspaceId,
    'synthetic-read-ciphertext',
  ]);
  await pg.query(
    'INSERT INTO notion_connection_identities VALUES ($1,$2,$3,$4,$5)',
    [
      connectionId,
      'digest/synthetic-read-ciphertext',
      identity.bot_id,
      identity.external_workspace_id,
      identity.credential_key,
    ]
  );
  const body: RichTextContent = {
    type: 'rich_text',
    blocks: {
      [blockId]: {
        id: blockId,
        type: 'paragraph',
        parentId: pageId,
        index: 'a0',
        attrs: { custom: 'keep' },
        content: [{ type: 'text', text: 'Local original' }],
      },
    },
  };
  const ydoc = new YDoc(),
    delta = ydoc.update(richTextContentSchema, body)!;
  await pg.query(
    'INSERT INTO documents(id,workspace_id,content,revision) VALUES($1,$2,$3,$4)',
    [pageId, workspaceId, JSON.stringify(body), '1']
  );
  await pg.query(
    'INSERT INTO document_updates(id,document_id,workspace_id,root_id,data,revision) VALUES($1,$2,$3,$4,$5,1)',
    [generateId(IdType.Update), pageId, workspaceId, rootId, delta]
  );
  await pg.exec(
    "SELECT setval(pg_get_serial_sequence('document_updates','revision'),1,true)"
  );
  provider.tree = [
    remote(sourceBlock, 'Notion original'),
    remote(sourceSibling, 'Keep sibling'),
  ];
  provider.version = 1;
  provider.writes = 0;
  provider.reads = 0;
  provider.loseAck = false;
  provider.blocked = false;
  provider.beforeRead = undefined;
  provider.beforeWrite = undefined;
  provider.beforeWriterGuard = undefined;
  provider.afterChildrenRead = undefined;
  write.mockClear();
});
afterAll(async () => {
  await createNotionPageTransfers.down!(db);
  await db.destroy();
});
async function compare() {
  await run(workspaceId, pageId, account, {
    action: 'link',
    input: {
      connectionId,
      source: 'https://notion.so/' + sourceId,
      confirm: true,
    },
  });
  return run(workspaceId, pageId, account, {
    action: 'compare',
  }) as Promise<NotionPageComparison>;
}
async function preview(
  direction: 'pull' | 'push',
  placement: 'replace' | 'before' | 'after' | 'end' = 'replace'
) {
  const comparison = await compare();
  let pushApprovalId;
  if (direction === 'push')
    pushApprovalId = (
      (await run(workspaceId, pageId, account, {
        action: 'approve-push',
        input: {
          comparisonId: comparison.id,
          token: 'synthetic-write',
          confirmSourceWrite: true,
        },
      })) as { id: string }
    ).id;
  const result = (await run(workspaceId, pageId, account, {
    action: 'preview',
    input: {
      comparisonId: comparison.id,
      direction,
      sourceOutlineId: direction === 'pull' ? sourceBlock : blockId,
      targetOutlineId: direction === 'pull' ? blockId : sourceBlock,
      placement,
      pushApprovalId,
    },
  })) as NotionPagePreview;
  expect(result.canApply).toBe(true);
  return result;
}
const apply = (p: NotionPagePreview) =>
  run(workspaceId, pageId, account, {
    action: 'apply',
    input: {
      previewId: p.id,
      confirm: true,
      acknowledgeDifferences: true,
      acknowledgeExternalRace: true,
    },
  }) as Promise<NotionPageOperation>;

it('relink checks active operations again under the link lock after its source read', async () => {
  const p = await preview('push', 'after');
  provider.loseAck = true;
  provider.beforeRead = async () => {
    expect((await apply(p)).status).toBe('uncertain');
  };
  await expect(
    run(workspaceId, pageId, account, {
      action: 'link',
      input: { connectionId, source: sourceId, confirm: true },
    })
  ).rejects.toThrow(/existing operation/);
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('version')
        .executeTakeFirst()
    )?.version
  ).toBe(1);
  expect(provider.writes).toBe(1);
});
it('source is reread after the exclusive source lease and a lost lease prevents HTTP mutation', async () => {
  const p = await preview('push');
  let runningReads = 0,
    leasedRead = false;
  provider.afterChildrenRead = async () => {
    const op = await db
      .selectFrom('notion_page_operations')
      .select('id')
      .where('status', '=', 'running')
      .executeTakeFirst();
    if (!op) return;
    runningReads++;
    if (runningReads === 2) {
      const lease = await db
        .selectFrom('notion_page_source_leases')
        .selectAll()
        .where('source_id', '=', sourceId)
        .executeTakeFirst();
      leasedRead = lease?.operation_id === op.id;
    }
  };
  provider.beforeWriterGuard = async () => {
    const lease = await db
      .selectFrom('notion_page_source_leases')
      .selectAll()
      .executeTakeFirstOrThrow();
    await db
      .updateTable('notion_page_source_leases')
      .set({ generation: lease.generation + 1 })
      .where('source_id', '=', sourceId)
      .execute();
  };
  expect((await apply(p)).status).toBe('uncertain');
  expect(leasedRead).toBe(true);
  expect(provider.writes).toBe(0);
});
it('a selected copy does not approve unrelated page differences or advance the page observation', async () => {
  const p = await preview('pull');
  const before = (
    await db
      .selectFrom('notion_page_links')
      .select('baseline')
      .executeTakeFirstOrThrow()
  ).baseline;
  await apply(p);
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('baseline')
        .executeTakeFirstOrThrow()
    ).baseline
  ).toEqual(before);
  const next = (await run(workspaceId, pageId, account, {
    action: 'compare',
  })) as NotionPageComparison;
  expect(next.page.reference?.kind).toBe('last-comparison');
  expect(next.page.status).toBe('local-change');
  const unchanged = (await run(workspaceId, pageId, account, {
    action: 'compare',
  })) as NotionPageComparison;
  expect(unchanged.page.status).toBe('unchanged-difference');
  expect(unchanged.page.notionText).toContain('Keep sibling');
});
it('expiry removes full snapshots while an unresolved journal remains independently reconcilable', async () => {
  const p = await preview('push');
  provider.loseAck = true;
  const result = await apply(p);
  await db
    .updateTable('notion_page_reviews')
    .set({ expires_at: new Date(0) })
    .execute();
  await cleanExpiredPageCredentials();
  expect(
    await db.selectFrom('notion_page_reviews').select('id').execute()
  ).toHaveLength(0);
  expect(
    (
      await db
        .selectFrom('notion_page_operations')
        .select('data')
        .executeTakeFirstOrThrow()
    ).data.steps[0]?.body
  ).not.toEqual({});
  await reconcilePageOperation(result.id);
  const journal = await db
    .selectFrom('notion_page_operations')
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(journal.status).toBe('completed');
  expect(journal.data.steps[0]?.body).toEqual({});
  expect(journal.data.steps[0]?.desiredHash).toBeTruthy();
  expect(JSON.stringify(journal.data)).not.toContain('Local original');
  expect(provider.writes).toBe(1);
});
it('reconcile refuses an old source generation even if the current actor still has page access', async () => {
  const p = await preview('push');
  provider.loseAck = true;
  const result = await apply(p);
  await db.updateTable('notion_page_links').set({ version: 2 }).execute();
  await expect(reconcilePageOperation(result.id)).rejects.toThrow(
    /approval changed/
  );
  expect(provider.writes).toBe(1);
});
it('a later selected Notion block changed during an earlier PATCH is held instead of overwritten', async () => {
  const first = generateId(IdType.Block),
    second = generateId(IdType.Block),
    child = '5'.repeat(32);
  await setLocalBody({
    type: 'rich_text',
    blocks: {
      [blockId]: {
        id: blockId,
        type: 'blockquote',
        parentId: pageId,
        index: 'a0',
        attrs: { container: true },
      },
      [first]: {
        id: first,
        type: 'paragraph',
        parentId: blockId,
        index: 'a0',
        content: [{ type: 'text', text: 'Local first' }],
      },
      [second]: {
        id: second,
        type: 'paragraph',
        parentId: blockId,
        index: 'a1',
        content: [{ type: 'text', text: 'Local second' }],
      },
    },
  });
  const parent = remote(sourceBlock, 'Source first');
  parent.type = 'callout';
  parent.callout = parent.paragraph;
  delete parent.paragraph;
  parent.has_children = true;
  const nested = remote(child, 'Source second');
  nested.parent = { type: 'block_id', block_id: sourceBlock };
  parent.children = [nested];
  provider.tree = [parent];
  const p = await preview('push');
  provider.beforeWrite = async () => {
    if (provider.writes === 0)
      nested.paragraph.rich_text = [
        { type: 'text', text: { content: 'Concurrent Notion child' } },
      ];
  };
  const result = await apply(p);
  expect(result.status).toBe('partially-applied');
  expect(result.completed).toBe(1);
  expect(provider.writes).toBe(1);
  expect(parent.callout.rich_text[0].text.content).toBe('Local first');
  expect(nested.paragraph.rich_text[0].text.content).toBe(
    'Concurrent Notion child'
  );
});
it('rotated credentials can be explicitly reapproved without reopening an old generation', async () => {
  const comparison = await compare();
  await db
    .updateTable('notion_connections')
    .set({ secret: 'rotated-read-ciphertext' })
    .where('id', '=', connectionId)
    .execute();
  await db
    .updateTable('notion_connection_identities')
    .set({ secret_version: 'digest/rotated-read-ciphertext' })
    .where('connection_id', '=', connectionId)
    .execute();
  const state = (await run(workspaceId, pageId, account, {
    action: 'state',
  })) as {
    binding: unknown;
    canCompare: boolean;
    canLink: boolean;
    requiresSourceApproval: boolean;
    recentOperations: unknown[];
  };
  expect(state).toMatchObject({
    binding: null,
    canCompare: false,
    canLink: true,
    requiresSourceApproval: true,
    recentOperations: [],
  });
  await run(workspaceId, pageId, account, {
    action: 'link',
    input: { connectionId, source: sourceId, confirm: true },
  });
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('version')
        .executeTakeFirst()
    )?.version
  ).toBe(2);
  await expect(
    run(workspaceId, pageId, account, {
      action: 'preview',
      input: {
        comparisonId: comparison.id,
        direction: 'pull',
        sourceOutlineId: sourceBlock,
        targetOutlineId: blockId,
        placement: 'replace',
      },
    })
  ).rejects.toThrow(/expired/);
  expect(provider.writes).toBe(0);
});
it('a deleted connection can be replaced through current local approval without old history disclosure', async () => {
  const p = await preview('pull');
  const old = await apply(p);
  await db
    .deleteFrom('notion_connections')
    .where('id', '=', connectionId)
    .execute();
  const replacement = generateId(IdType.Job);
  await pg.query('INSERT INTO notion_connections VALUES ($1,$2,$3,true)', [
    replacement,
    workspaceId,
    'replacement-secret',
  ]);
  await pg.query(
    'INSERT INTO notion_connection_identities VALUES ($1,$2,$3,$4,$5)',
    [
      replacement,
      'digest/replacement-secret',
      identity.bot_id,
      identity.external_workspace_id,
      identity.credential_key,
    ]
  );
  const state = (await run(workspaceId, pageId, account, {
    action: 'state',
  })) as { binding: unknown; requiresSourceApproval: boolean };
  expect(state.binding).toBeNull();
  expect(state.requiresSourceApproval).toBe(true);
  const renewed = (await run(workspaceId, pageId, account, {
    action: 'link',
    input: { connectionId: replacement, source: sourceId, confirm: true },
  })) as { binding: { connectionId: string }; recentOperations: unknown[] };
  expect(renewed.binding.connectionId).toBe(replacement);
  expect(renewed.recentOperations).toHaveLength(0);
  await expect(
    run(workspaceId, pageId, account, {
      action: 'operation',
      input: { operationId: old.id },
    })
  ).rejects.toThrow(/unavailable/);
});
it('a new current page administrator can explicitly approve a source after the former actor leaves', async () => {
  const comparison = await compare(),
    other = generateId(IdType.Account),
    member = generateId(IdType.User),
    device = generateId(IdType.Device);
  await pg.query('INSERT INTO accounts VALUES($1,1)', [other]);
  await pg.query('INSERT INTO devices VALUES($1,$2)', [device, other]);
  await pg.query('INSERT INTO users VALUES($1,$2,$3,1,$4)', [
    member,
    other,
    workspaceId,
    'admin',
  ]);
  await db
    .updateTable('users')
    .set({ status: 2 })
    .where('id', '=', userId)
    .execute();
  await pg.query('UPDATE nodes SET attributes=$1 WHERE id=$2', [
    JSON.stringify({ type: 'space', collaborators: { [member]: 'editor' } }),
    rootId,
  ]);
  const actor = { id: other, deviceId: device };
  const state = (await run(workspaceId, pageId, actor, {
    action: 'state',
  })) as { canLink: boolean; binding: unknown; recentOperations: unknown[] };
  expect(state).toMatchObject({
    canLink: true,
    binding: null,
    recentOperations: [],
  });
  await run(workspaceId, pageId, actor, {
    action: 'link',
    input: { connectionId, source: sourceId, confirm: true },
  });
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('actor_id')
        .executeTakeFirst()
    )?.actor_id
  ).toBe(member);
  await expect(
    run(workspaceId, pageId, actor, {
      action: 'preview',
      input: {
        comparisonId: comparison.id,
        direction: 'pull',
        sourceOutlineId: sourceBlock,
        targetOutlineId: blockId,
        placement: 'replace',
      },
    })
  ).rejects.toThrow(/expired/);
});
it('explicit reapproval keeps unknown prior operations held', async () => {
  const p = await preview('push', 'after');
  provider.loseAck = true;
  const result = await apply(p);
  expect(result.status).toBe('uncertain');
  await db
    .updateTable('notion_connections')
    .set({ secret: 'rotated' })
    .where('id', '=', connectionId)
    .execute();
  await db
    .updateTable('notion_connection_identities')
    .set({ secret_version: 'digest/rotated' })
    .where('connection_id', '=', connectionId)
    .execute();
  await expect(
    run(workspaceId, pageId, account, {
      action: 'link',
      input: { connectionId, source: sourceId, confirm: true },
    })
  ).rejects.toThrow(/existing operation/);
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('version')
        .executeTakeFirst()
    )?.version
  ).toBe(1);
  expect(provider.writes).toBe(1);
});
it('an incompatible first-child insertion is rejected during preview without body writes', async () => {
  const toggle = generateId(IdType.Block),
    summary = generateId(IdType.Block);
  await setLocalBody({
    type: 'rich_text',
    blocks: {
      [toggle]: { id: toggle, type: 'toggle', parentId: pageId, index: 'a0' },
      [summary]: {
        id: summary,
        type: 'paragraph',
        parentId: toggle,
        index: 'a0',
        content: [{ type: 'text', text: 'Summary' }],
      },
    },
  });
  const heading = remote(sourceBlock, 'Heading');
  heading.type = 'heading_1';
  heading.heading_1 = heading.paragraph;
  delete heading.paragraph;
  provider.tree = [heading];
  const comparison = await compare();
  const before = await db.selectFrom('documents').selectAll().execute();
  const p = (await run(workspaceId, pageId, account, {
    action: 'preview',
    input: {
      comparisonId: comparison.id,
      direction: 'pull',
      sourceOutlineId: sourceBlock,
      targetOutlineId: summary,
      placement: 'before',
    },
  })) as NotionPagePreview;
  expect(p.canApply).toBe(false);
  expect(p.blockedReason).toMatch(/paragraph/);
  expect(await db.selectFrom('documents').selectAll().execute()).toEqual(
    before
  );
  expect(provider.writes).toBe(0);
});
it.each(['link', 'bold-link', 'italic-highlight', 'bold-link-highlight'])(
  'an unchanged %s target survives JSONB roundtrips and can be explicitly replaced',
  async (kind) => {
    const part: {
      type: string;
      text: { content: string; link?: { url: string } };
      annotations: Record<string, unknown>;
    } = { type: 'text', text: { content: 'Notion original' }, annotations: {} };
    if (kind.includes('link'))
      part.text.link = { url: 'https://example.com/original' };
    if (kind.includes('bold')) part.annotations.bold = true;
    if (kind.includes('italic')) part.annotations.italic = true;
    if (kind.includes('highlight'))
      part.annotations.color = 'yellow_background';
    provider.tree[0].paragraph.rich_text = [part];
    const p = await preview('push');
    expect((await apply(p)).status).toBe('completed');
    expect(provider.writes).toBe(1);
    expect(provider.tree[0].paragraph.rich_text[0].text.content).toBe(
      'Local original'
    );
  }
);
it('a changed target link is not hidden by canonical object ordering', async () => {
  provider.tree[0].paragraph.rich_text[0].text.link = {
    url: 'https://example.com/original',
  };
  const p = await preview('push');
  provider.tree[0].paragraph.rich_text[0].text.link = {
    url: 'https://example.com/concurrent',
  };
  provider.version++;
  await expect(apply(p)).rejects.toThrow(/changed/);
  expect(provider.writes).toBe(0);
  expect(provider.tree[0].paragraph.rich_text[0].text.link.url).toBe(
    'https://example.com/concurrent'
  );
});
it('current local authority can close a revoked unknown result without source reads and explicitly reapprove', async () => {
  const p = await preview('push', 'after');
  provider.loseAck = true;
  const unknown = await apply(p);
  await db
    .updateTable('notion_connections')
    .set({ secret: 'rotated-read' })
    .where('id', '=', connectionId)
    .execute();
  await db
    .updateTable('notion_connection_identities')
    .set({ secret_version: 'digest/rotated-read' })
    .where('connection_id', '=', connectionId)
    .execute();
  const state = (await run(workspaceId, pageId, account, {
    action: 'state',
  })) as {
    pendingTransfer: { id: string; status: string; canClose: boolean };
    binding: unknown;
    recentOperations: unknown[];
  };
  expect(state).toMatchObject({
    binding: null,
    recentOperations: [],
    pendingTransfer: { id: unknown.id, status: 'uncertain', canClose: true },
  });
  expect(JSON.stringify(state)).not.toContain(sourceId);
  const reads = provider.reads,
    writes = provider.writes;
  await expect(
    run(workspaceId, pageId, account, {
      action: 'close-pending',
      input: { operationId: unknown.id, confirmUnverified: false },
    } as never)
  ).rejects.toThrow(/confirmation/);
  const closed = (await run(workspaceId, pageId, account, {
    action: 'close-pending',
    input: { operationId: unknown.id, confirmUnverified: true },
  })) as { requiresSourceApproval: boolean; pendingTransfer?: unknown };
  expect(closed.requiresSourceApproval).toBe(true);
  expect(closed.pendingTransfer).toBeUndefined();
  expect(provider.reads).toBe(reads);
  expect(provider.writes).toBe(writes);
  const journal = await db
    .selectFrom('notion_page_operations')
    .selectAll()
    .where('id', '=', unknown.id)
    .executeTakeFirstOrThrow();
  expect(journal.status).toBe('closed');
  expect(journal.data.completed).toBe(0);
  expect(journal.data.steps[0]?.state).toBe('uncertain');
  expect(journal.data.steps[0]?.body).toEqual({});
  expect(journal.data.closure).toMatchObject({
    actorId: userId,
    sourceResultVerified: false,
  });
  await run(workspaceId, pageId, account, {
    action: 'link',
    input: { connectionId, source: sourceId, confirm: true },
  });
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('version')
        .executeTakeFirst()
    )?.version
  ).toBe(2);
  expect(provider.writes).toBe(writes);
});
it('an administrator can close after actor departure without receiving the old source or journal', async () => {
  const p = await preview('push');
  provider.loseAck = true;
  const unknown = await apply(p);
  const other = generateId(IdType.Account),
    member = generateId(IdType.User),
    device = generateId(IdType.Device);
  await pg.query('INSERT INTO accounts VALUES($1,1)', [other]);
  await pg.query('INSERT INTO devices VALUES($1,$2)', [device, other]);
  await pg.query('INSERT INTO users VALUES($1,$2,$3,1,$4)', [
    member,
    other,
    workspaceId,
    'admin',
  ]);
  await db
    .updateTable('users')
    .set({ status: 2 })
    .where('id', '=', userId)
    .execute();
  await pg.query('UPDATE nodes SET attributes=$1 WHERE id=$2', [
    JSON.stringify({ type: 'space', collaborators: { [member]: 'editor' } }),
    rootId,
  ]);
  const actor = { id: other, deviceId: device };
  const state = (await run(workspaceId, pageId, actor, {
    action: 'state',
  })) as { pendingTransfer: { id: string }; recentOperations: unknown[] };
  expect(state.pendingTransfer.id).toBe(unknown.id);
  expect(state.recentOperations).toHaveLength(0);
  expect(JSON.stringify(state)).not.toContain(sourceId);
  expect(JSON.stringify(state)).not.toContain('Local original');
  const reads = provider.reads;
  await run(workspaceId, pageId, actor, {
    action: 'close-pending',
    input: { operationId: unknown.id, confirmUnverified: true },
  });
  expect(provider.reads).toBe(reads);
  expect(provider.writes).toBe(1);
  await run(workspaceId, pageId, actor, {
    action: 'link',
    input: { connectionId, source: sourceId, confirm: true },
  });
  expect(
    (
      await db
        .selectFrom('notion_page_links')
        .select('actor_id')
        .executeTakeFirst()
    )?.actor_id
  ).toBe(member);
});
it('unverified administrative close still requires both current editor and Workspace administrator authority', async () => {
  const p = await preview('push');
  provider.loseAck = true;
  const unknown = await apply(p);
  await db
    .updateTable('notion_connections')
    .set({ secret: 'revoked-for-close-test' })
    .where('id', '=', connectionId)
    .execute();
  const reads = provider.reads;
  await db
    .updateTable('users')
    .set({ role: 'collaborator' })
    .where('id', '=', userId)
    .execute();
  await expect(
    run(workspaceId, pageId, account, {
      action: 'close-pending',
      input: { operationId: unknown.id, confirmUnverified: true },
    })
  ).rejects.toThrow(/administrator/);
  await db
    .updateTable('users')
    .set({ role: 'owner' })
    .where('id', '=', userId)
    .execute();
  await pg.query('UPDATE nodes SET attributes=$1 WHERE id=$2', [
    JSON.stringify({ type: 'space', collaborators: { [userId]: 'viewer' } }),
    rootId,
  ]);
  await expect(
    run(workspaceId, pageId, account, {
      action: 'close-pending',
      input: { operationId: unknown.id, confirmUnverified: true },
    })
  ).rejects.toThrow(/permission/);
  expect(
    (
      await db
        .selectFrom('notion_page_operations')
        .select('status')
        .where('id', '=', unknown.id)
        .executeTakeFirst()
    )?.status
  ).toBe('uncertain');
  expect(provider.reads).toBe(reads);
  expect(provider.writes).toBe(1);
});
it('an actual in-flight request cannot be administratively closed after credentials are revoked', async () => {
  const p = await preview('push');
  let entered!: () => void, resume!: () => void;
  const sending = new Promise<void>((resolve) => {
      entered = resolve;
    }),
    gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
  provider.beforeWrite = async () => {
    entered();
    await gate;
  };
  const applying = apply(p);
  await sending;
  try {
    await db
      .updateTable('notion_connections')
      .set({ secret: 'rotated-in-flight' })
      .where('id', '=', connectionId)
      .execute();
    await db
      .updateTable('notion_connection_identities')
      .set({ secret_version: 'digest/rotated-in-flight' })
      .where('connection_id', '=', connectionId)
      .execute();
    const state = (await run(workspaceId, pageId, account, {
      action: 'state',
    })) as { pendingTransfer: { id: string; canClose: boolean } };
    expect(state.pendingTransfer.canClose).toBe(false);
    await expect(
      run(workspaceId, pageId, account, {
        action: 'close-pending',
        input: {
          operationId: state.pendingTransfer.id,
          confirmUnverified: true,
        },
      })
    ).rejects.toThrow(/sending/);
    expect(provider.writes).toBe(0);
  } finally {
    resume();
  }
  const result = await applying;
  expect(result.status).toBe('uncertain');
  expect(provider.writes).toBe(1);
  await run(workspaceId, pageId, account, {
    action: 'close-pending',
    input: { operationId: result.id, confirmUnverified: true },
  });
  expect(
    (
      await db
        .selectFrom('notion_page_operations')
        .select('status')
        .where('id', '=', result.id)
        .executeTakeFirst()
    )?.status
  ).toBe('closed');
  expect(provider.writes).toBe(1);
});
it('the same approved actor can inspect from a fresh valid device after the original session is revoked', async () => {
  const p = await preview('push');
  provider.loseAck = true;
  const unknown = await apply(p);
  const freshDevice = generateId(IdType.Device);
  await db.deleteFrom('devices').where('id', '=', deviceId).execute();
  await pg.query('INSERT INTO devices VALUES($1,$2)', [freshDevice, accountId]);
  const result = (await run(
    workspaceId,
    pageId,
    { id: accountId, deviceId: freshDevice },
    { action: 'reconcile', input: { operationId: unknown.id } }
  )) as NotionPageOperation;
  expect(result.status).toBe('completed');
  expect(provider.writes).toBe(1);
  await expect(
    run(workspaceId, pageId, account, {
      action: 'operation',
      input: { operationId: unknown.id },
    })
  ).rejects.toThrow(/unavailable/);
});
it('comparison and visual source selection never write either body or the read connection', async () => {
  const original = await db.selectFrom('documents').selectAll().execute();
  const comparison = await compare();
  expect(comparison.page.rows[0]?.change).toBe('changed');
  expect(comparison.page.rows[0]?.local?.id).toBe(blockId);
  expect(await db.selectFrom('documents').selectAll().execute()).toEqual(
    original
  );
  expect(provider.writes).toBe(0);
  expect(
    (await db.selectFrom('notion_connections').selectAll().executeTakeFirst())
      ?.secret
  ).toBe('synthetic-read-ciphertext');
});
it('Pull commits the CRDT and checkpoint together and keeps IDs/attrs/unrelated provider body', async () => {
  const p = await preview('pull'),
    result = await apply(p);
  expect(result.status).toBe('completed');
  const row = await db
    .selectFrom('documents')
    .selectAll()
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow();
  const body = row.content as RichTextContent;
  expect(body.blocks[blockId]?.content?.[0]?.text).toBe('Notion original');
  expect(body.blocks[blockId]?.attrs).toEqual({ custom: 'keep' });
  const ydoc = new YDoc();
  for (const update of await db
    .selectFrom('document_updates')
    .select('data')
    .orderBy('revision')
    .execute())
    ydoc.applyUpdate(update.data);
  expect(ydoc.getObject()).toEqual(body);
  expect(provider.writes).toBe(0);
  expect(await apply(p)).toEqual(result);
});
const setLocked = (locked: boolean) =>
  pg.query(
    "UPDATE nodes SET attributes=attributes||jsonb_build_object('locked',$1::boolean) WHERE id=$2",
    [locked, pageId]
  );
const localText = async () =>
  (
    (
      await db
        .selectFrom('documents')
        .select('content')
        .where('id', '=', pageId)
        .executeTakeFirstOrThrow()
    ).content as RichTextContent
  ).blocks[blockId]?.content?.[0]?.text;
it('copies nothing into a locked page, and says why before anything is applied', async () => {
  await setLocked(true);
  const comparison = await compare();
  const result = (await run(workspaceId, pageId, account, {
    action: 'preview',
    input: {
      comparisonId: comparison.id,
      direction: 'pull',
      sourceOutlineId: sourceBlock,
      targetOutlineId: blockId,
      placement: 'replace',
    },
  })) as NotionPagePreview;
  expect(result).toMatchObject({
    canApply: false,
    blockedReason: expect.stringContaining('locked'),
  });
  await expect(apply(result)).rejects.toThrow();
  expect(await localText()).toBe('Local original');
});
it('copies nothing into a locked row', async () => {
  await pg.query(
    "UPDATE nodes SET type='record',attributes=attributes||$1::jsonb WHERE id=$2",
    [JSON.stringify({ type: 'record', databaseId: rootId, fields: {} }), pageId]
  );
  const open = await preview('pull');
  expect(open).toMatchObject({ canApply: true });
  await setLocked(true);
  expect(await apply(open)).not.toMatchObject({ status: 'completed' });
  expect(await localText()).toBe('Local original');
});
it('copies nothing into a page that was locked after the preview', async () => {
  const p = await preview('pull');
  await setLocked(true);
  expect(await apply(p)).not.toMatchObject({ status: 'completed' });
  expect(await localText()).toBe('Local original');
});
it('still sends the text of a locked page', async () => {
  await setLocked(true);
  expect(await apply(await preview('push'))).toMatchObject({
    status: 'completed',
  });
});
it('Push changes only the selected rich text; credentials remain encrypted then are erased', async () => {
  const p = await preview('push');
  const approval = await db
    .selectFrom('notion_page_approvals')
    .selectAll()
    .executeTakeFirstOrThrow();
  expect(approval.secret).not.toContain('synthetic-write');
  const originalSibling = structuredClone(provider.tree[1]);
  const result = await apply(p);
  expect(result.status).toBe('completed');
  expect(provider.writes).toBe(1);
  expect(provider.tree[0].paragraph.rich_text[0].text.content).toBe(
    'Local original'
  );
  expect(provider.tree[1]).toEqual(originalSibling);
  expect(
    (
      await db
        .selectFrom('notion_page_approvals')
        .select('secret')
        .executeTakeFirst()
    )?.secret
  ).toBeNull();
  expect(await apply(p)).toEqual(result);
  expect(provider.writes).toBe(1);
});
it('rejects stale previews after either page changes', async () => {
  const p = await preview('push');
  provider.tree[0].paragraph.rich_text[0].text.content = 'Changed externally';
  provider.version++;
  await expect(apply(p)).rejects.toThrow(/changed/);
  expect(provider.writes).toBe(0);
});
it('source grants and actor/account/page permissions are rechecked before provider requests', async () => {
  const p = await preview('push');
  await db
    .updateTable('notion_connections')
    .set({ enabled: false })
    .where('id', '=', connectionId)
    .execute();
  await expect(apply(p)).rejects.toThrow(/approval/);
  expect(provider.writes).toBe(0);
  expect(
    (
      await db
        .selectFrom('notion_page_approvals')
        .select('secret')
        .executeTakeFirst()
    )?.secret
  ).toBeNull();
});
it('different actor and metadata alone cannot read the approved source or cached review', async () => {
  const comparison = await compare();
  const otherId = generateId(IdType.Account),
    otherUser = generateId(IdType.User),
    otherDevice = generateId(IdType.Device);
  await pg.query('INSERT INTO accounts VALUES($1,1)', [otherId]);
  await pg.query('INSERT INTO devices VALUES($1,$2)', [otherDevice, otherId]);
  await pg.query('INSERT INTO users VALUES($1,$2,$3,1,$4)', [
    otherUser,
    otherId,
    workspaceId,
    'owner',
  ]);
  await pg.query('UPDATE nodes SET attributes=$1 WHERE id=$2', [
    JSON.stringify({
      type: 'space',
      collaborators: { [userId]: 'admin', [otherUser]: 'admin' },
    }),
    rootId,
  ]);
  await expect(
    run(
      workspaceId,
      pageId,
      { id: otherId, deviceId: otherDevice },
      {
        action: 'preview',
        input: {
          comparisonId: comparison.id,
          direction: 'pull',
          sourceOutlineId: sourceBlock,
          targetOutlineId: blockId,
          placement: 'replace',
        },
      }
    )
  ).rejects.toThrow(/approval/);
});
it('lost PATCH ACK is visible on reentry and reconciled without a second write', async () => {
  const p = await preview('push');
  provider.loseAck = true;
  const result = await apply(p);
  expect(result.status).toBe('uncertain');
  expect(provider.writes).toBe(1);
  const state = (await run(workspaceId, pageId, account, {
    action: 'state',
  })) as { recentOperations: NotionPageOperation[] };
  expect(state.recentOperations[0]?.id).toBe(result.id);
  await reconcilePageOperation(result.id);
  const read = (await run(workspaceId, pageId, account, {
    action: 'operation',
    input: { operationId: result.id },
  })) as NotionPageOperation;
  expect(read.status).toBe('completed');
  expect(provider.writes).toBe(1);
});
it('lost append ACK never adopts pre-existing IDs or automatically appends again', async () => {
  const p = await preview('push', 'after');
  provider.loseAck = true;
  const result = await apply(p);
  expect(result.status).toBe('uncertain');
  expect(provider.tree).toHaveLength(3);
  await reconcilePageOperation(result.id);
  await scanPageOperations();
  expect(provider.writes).toBe(1);
  const read = (await run(workspaceId, pageId, account, {
    action: 'operation',
    input: { operationId: result.id },
  })) as NotionPageOperation;
  expect(read.status).toBe('uncertain');
});
it('explicit before/after insertion uses the verified parent and position', async () => {
  const p = await preview('push', 'before');
  expect((await apply(p)).status).toBe('completed');
  expect(provider.tree.map((b) => b.id)).toEqual([
    'f'.repeat(32),
    sourceBlock,
    sourceSibling,
  ]);
  expect(provider.tree[0].paragraph.rich_text[0].text.content).toBe(
    'Local original'
  );
});
it('expired or revoked approval secrets are cleared by periodic cleanup without returning them', async () => {
  await preview('push');
  await db
    .updateTable('notion_page_approvals')
    .set({ expires_at: new Date(0) })
    .execute();
  await cleanExpiredPageCredentials();
  expect(
    (
      await db
        .selectFrom('notion_page_approvals')
        .select('secret')
        .executeTakeFirst()
    )?.secret
  ).toBeNull();
  const serialized =
    JSON.stringify(
      await db.selectFrom('notion_page_reviews').select('data').execute()
    ) +
    JSON.stringify(
      await db.selectFrom('notion_page_operations').select('data').execute()
    );
  expect(serialized).not.toContain('synthetic-write');
});
it('revoking page ACL during a source read prevents the later write and clears approval', async () => {
  const p = await preview('push');
  provider.beforeRead = async () => {
    await pg.query('UPDATE nodes SET attributes=$1 WHERE id=$2', [
      JSON.stringify({ type: 'space', collaborators: { [userId]: 'viewer' } }),
      rootId,
    ]);
  };
  await expect(apply(p)).rejects.toThrow(/permission/);
  expect(provider.writes).toBe(0);
  await cleanExpiredPageCredentials();
  expect(
    (
      await db
        .selectFrom('notion_page_approvals')
        .select('secret')
        .executeTakeFirst()
    )?.secret
  ).toBeNull();
});
it('a local change during provider reads cannot be overwritten by the old preview', async () => {
  const p = await preview('pull');
  provider.beforeRead = async () => {
    const row = await db
      .selectFrom('documents')
      .select('content')
      .where('id', '=', pageId)
      .executeTakeFirstOrThrow();
    const body = row.content as RichTextContent;
    body.blocks[blockId]!.content = [
      { type: 'text', text: 'Concurrent local edit' },
    ];
    await pg.query('UPDATE documents SET content=$1,revision=$2 WHERE id=$3', [
      JSON.stringify(body),
      '99',
      pageId,
    ]);
  };
  const result = await apply(p);
  expect(result.status).toBe('conflict');
  const row = await db
    .selectFrom('documents')
    .select('content')
    .where('id', '=', pageId)
    .executeTakeFirstOrThrow();
  expect(
    (row.content as RichTextContent).blocks[blockId]?.content?.[0]?.text
  ).toBe('Concurrent local edit');
  expect(provider.writes).toBe(0);
});
it('stale worker generations cannot overwrite newer journal state or start a write', async () => {
  const p = await preview('push');
  let triggered = false;
  provider.beforeRead = async () => {
    const row = await db
      .selectFrom('notion_page_operations')
      .selectAll()
      .where('status', '=', 'running')
      .executeTakeFirst();
    if (row) {
      triggered = true;
      await db
        .updateTable('notion_page_operations')
        .set({
          generation: row.generation + 1,
          status: 'uncertain',
          lease_until: null,
        })
        .where('id', '=', row.id)
        .execute();
    } else
      provider.beforeRead = async () => {
        const running = await db
          .selectFrom('notion_page_operations')
          .selectAll()
          .where('status', '=', 'running')
          .executeTakeFirstOrThrow();
        triggered = true;
        await db
          .updateTable('notion_page_operations')
          .set({
            generation: running.generation + 1,
            status: 'uncertain',
            lease_until: null,
          })
          .where('id', '=', running.id)
          .execute();
      };
  };
  const result = await apply(p);
  expect(triggered).toBe(true);
  expect(result.status).toBe('uncertain');
  expect(provider.writes).toBe(0);
});
it('closing an unresolved append requires explicit review and preserves unconfirmed evidence', async () => {
  const p = await preview('push', 'after');
  provider.loseAck = true;
  const result = await apply(p);
  await run(workspaceId, pageId, account, {
    action: 'reconcile',
    input: { operationId: result.id, confirmObserved: true },
  });
  const row = await db
    .selectFrom('notion_page_operations')
    .selectAll()
    .where('id', '=', result.id)
    .executeTakeFirstOrThrow();
  expect(row.status).toBe('closed');
  expect(row.data.steps[0]?.state).toBe('uncertain');
  expect(row.data.completed).toBe(0);
  expect((await apply(p)).status).toBe('closed');
  expect(provider.writes).toBe(1);
});
it('source regions from another page or an unowned block are not valid copy destinations', async () => {
  const comparison = await compare();
  const bad = (await run(workspaceId, pageId, account, {
    action: 'preview',
    input: {
      comparisonId: comparison.id,
      direction: 'push',
      sourceOutlineId: blockId,
      targetOutlineId: '9'.repeat(32),
      placement: 'replace',
    },
  })) as NotionPagePreview;
  expect(bad.canApply).toBe(false);
  expect(provider.writes).toBe(0);
});
it('source URLs keep only the explicit page ID and never persist query credentials', async () => {
  await run(workspaceId, pageId, account, {
    action: 'link',
    input: {
      connectionId,
      source: 'https://notion.so/' + sourceId + '?secret=synthetic-query',
      confirm: true,
    },
  });
  expect(
    JSON.stringify(
      await db.selectFrom('notion_page_links').selectAll().execute()
    )
  ).not.toContain('synthetic-query');
  provider.tree[0].paragraph.rich_text[0].text.link = {
    url: 'https://example.invalid/?X-Amz-Signature=private-fixture',
  };
  const comparison = (await run(workspaceId, pageId, account, {
    action: 'compare',
  })) as NotionPageComparison;
  expect(comparison.notion.slots[0]?.supported).toBe(false);
  expect(JSON.stringify(comparison)).not.toContain('private-fixture');
  expect(
    JSON.stringify(
      await db.selectFrom('notion_page_reviews').select('data').execute()
    )
  ).not.toContain('private-fixture');
});
it('a successful write followed by deferred readback is never retried as a pending mutation', async () => {
  const p = await preview('push', 'after');
  provider.beforeWrite = async () => {
    provider.beforeRead = async () => {
      throw new NotionRateError(false, Date.now() + 30000);
    };
  };
  const result = await apply(p);
  expect(result.status).toBe('uncertain');
  expect(provider.writes).toBe(1);
  provider.beforeWrite = undefined;
  await scanPageOperations();
  expect(provider.writes).toBe(1);
  await reconcilePageOperation(result.id);
  const read = (await run(workspaceId, pageId, account, {
    action: 'operation',
    input: { operationId: result.id },
  })) as NotionPageOperation;
  expect(read.status).toBe('completed');
  expect(provider.writes).toBe(1);
});
