import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  ApiErrorCode,
  generateId,
  IdType,
  richTextContentSchema,
  type GroupAction,
  type RichTextContent,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { refreshBodySearchBatch } from '@colanode/server/jobs/body-search-refresh';
import { createDocument, updateDocument } from '@colanode/server/lib/documents';
import { createNode } from '@colanode/server/lib/nodes';

import { buildTestApp } from '../helpers/app';
import { refreshBodySearch } from '../helpers/body-search';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
afterAll(() => app.close());

const body = (parentId: string, text: string): RichTextContent => ({
  type: 'rich_text',
  blocks: {
    paragraph: {
      id: 'paragraph',
      parentId,
      index: 'a0',
      type: 'paragraph',
      content: [{ type: 'text', text }],
    },
  },
});

const seed = async () => {
  const [owner, guest] = await Promise.all([createAccount(), createAccount()]);
  const [workspace, other] = await Promise.all([
    createWorkspace({ createdBy: owner.id }),
    createWorkspace({ createdBy: owner.id }),
  ]);
  const [admin, reader, otherAdmin, ownerDevice, guestDevice] =
    await Promise.all([
      createUser({ account: owner, workspaceId: workspace.id, role: 'owner' }),
      createUser({ account: guest, workspaceId: workspace.id, role: 'guest' }),
      createUser({ account: owner, workspaceId: other.id, role: 'owner' }),
      createDevice({ accountId: owner.id }),
      createDevice({ accountId: guest.id }),
    ]);
  const rootId = await createSpaceNode({
    workspaceId: workspace.id,
    userId: admin.id,
  });
  const otherRootId = await createSpaceNode({
    workspaceId: other.id,
    userId: otherAdmin.id,
  });
  const context = { workspaceId: workspace.id, userId: admin.id, rootId };
  const otherContext = {
    workspaceId: other.id,
    userId: otherAdmin.id,
    rootId: otherRootId,
  };
  const [page, privatePage, emptyPage, otherPage] = await Promise.all([
    createPageNode({ ...context, parentId: rootId, name: 'Shared page' }),
    createPageNode({
      ...context,
      parentId: rootId,
      name: 'Private fixture title',
    }),
    createPageNode({ ...context, parentId: rootId, name: 'Title only orbit' }),
    createPageNode({
      ...otherContext,
      parentId: otherRootId,
      name: 'Other fixture title',
    }),
  ]);

  const db = generateId(IdType.Database);
  const record = generateId(IdType.Record);
  const folder = generateId(IdType.Folder);
  await createNode({
    ...context,
    nodeId: db,
    attributes: {
      type: 'database',
      parentId: page,
      fields: {},
      name: 'Shared database',
    },
  });
  await createNode({
    ...context,
    nodeId: record,
    attributes: {
      type: 'record',
      parentId: db,
      databaseId: db,
      fields: {},
      name: 'Shared record',
    },
  });
  await createNode({
    ...context,
    nodeId: folder,
    attributes: { type: 'folder', parentId: page, name: 'Unshared folder' },
  });
  const nested = await createPageNode({
    ...context,
    parentId: folder,
    name: 'Unshared nested fixture',
  });

  const initial = body(page, 'Initial text');
  const pageContent = body(page, 'An ORBIT appears in this body');
  pageContent.blocks.linked = {
    id: 'linked',
    parentId: page,
    index: 'a1',
    type: 'page',
    attrs: { sourceId: privatePage, title: 'Hidden reference title' },
  };
  pageContent.blocks.unreachable = {
    id: 'unreachable',
    parentId: 'linked',
    index: 'a0',
    type: 'paragraph',
    content: [{ type: 'text', text: 'reference-token' }],
  };

  await Promise.all([
    createDocument({ ...context, nodeId: page, content: initial }),
    createDocument({
      ...context,
      nodeId: record,
      content: body(record, 'Record orbit'),
    }),
    createDocument({
      ...context,
      nodeId: privatePage,
      content: body(privatePage, 'Private orbit'),
    }),
    createDocument({
      ...context,
      nodeId: nested,
      content: body(nested, 'Nested orbit'),
    }),
    createDocument({
      ...otherContext,
      nodeId: otherPage,
      content: body(otherPage, 'Cross-workspace orbit'),
    }),
  ]);
  const revision = await updateDocument({
    ...context,
    documentId: page,
    updater: () => pageContent,
  });

  const prefix = (workspaceId: string) =>
    `/client/v1/workspaces/${workspaceId}`;
  const ownerHeaders = buildAuthHeader(ownerDevice.token);
  const guestHeaders = buildAuthHeader(guestDevice.token);
  const grant = (enabled: boolean) =>
    app.inject({
      method: 'PUT',
      url: `${prefix(workspace.id)}/page-shares/${page}/viewers`,
      headers: ownerHeaders,
      payload: { viewerId: reader.id, enabled },
    });

  return {
    workspace,
    other,
    page,
    privatePage,
    emptyPage,
    otherPage,
    db,
    record,
    nested,
    revision,
    pageContent,
    prefix,
    ownerHeaders,
    guestHeaders,
    grant,
    reader,
    context,
  };
};

let fixture: Awaited<ReturnType<typeof seed>>;
beforeAll(async () => {
  fixture = await seed();
  await refreshBodySearch();
});

const snapshot = (
  documentId: string,
  headers: Record<string, string>,
  workspaceId = fixture.workspace.id
) =>
  app.inject({
    method: 'GET',
    url: `${fixture.prefix(workspaceId)}/bodies/${documentId}/snapshot`,
    headers,
  });

const presence = (
  documentId: string,
  headers: Record<string, string>,
  workspaceId = fixture.workspace.id
) =>
  app.inject({
    method: 'GET',
    url: `${fixture.prefix(workspaceId)}/bodies/${documentId}/presence`,
    headers,
  });

const search = (
  payload: { q: string; cursor?: string; limit?: number; databases?: boolean },
  headers: Record<string, string>,
  workspaceId = fixture.workspace.id
) =>
  app.inject({
    method: 'POST',
    url: `${fixture.prefix(workspaceId)}/bodies/search`,
    headers,
    payload,
  });

it('returns a revision and mergeable Yjs state for a readable page or record', async () => {
  const { page, record, revision, pageContent, emptyPage, ownerHeaders } =
    fixture;
  const response = await snapshot(page, ownerHeaders);
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  const data = response.json();
  expect(data).toMatchObject({
    id: page,
    kind: 'page',
    mode: 'crdt',
    revision,
    content: pageContent,
  });
  const client = new YDoc(data.state);
  expect(client.getObject()).toEqual(pageContent);
  client.applyUpdate(data.state);
  expect(client.getObject()).toEqual(pageContent);

  const next = body(page, 'Next edit from the server state');
  const update = new YDoc(data.state).update(richTextContentSchema, next);
  expect(update).toBeTruthy();
  client.applyUpdate(update!);
  expect(client.getObject()).toEqual(next);

  const recordResponse = await snapshot(record, ownerHeaders);
  expect(recordResponse.statusCode).toBe(200);
  expect(recordResponse.json()).toMatchObject({
    id: record,
    kind: 'record',
    mode: 'crdt',
  });
  expect((await snapshot(emptyPage, ownerHeaders)).json()).toEqual({
    id: emptyPage,
    kind: 'page',
    mode: 'crdt',
    content: null,
    revision: null,
    state: null,
    offlineAllowed: true,
  });
});

it('returns the states of several bodies, without those the caller cannot read whole', async () => {
  const {
    page,
    record,
    emptyPage,
    otherPage,
    privatePage,
    ownerHeaders,
    guestHeaders,
    grant,
  } = fixture;
  const snapshots = (ids: string[], headers: Record<string, string>) =>
    app.inject({
      method: 'POST',
      url: `${fixture.prefix(fixture.workspace.id)}/bodies/snapshots`,
      headers,
      payload: { ids },
    });
  const missing = generateId(IdType.Page);
  const response = await snapshots(
    [page, record, emptyPage, otherPage, missing],
    ownerHeaders
  );
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  const states = new Map<string, { revision: string; state: string }>(
    response
      .json()
      .snapshots.map((item: { id: string }) => [item.id, item] as const)
  );
  expect([...states.keys()].sort()).toEqual([page, record, emptyPage].sort());
  expect(states.get(emptyPage)).toEqual({
    id: emptyPage,
    revision: null,
    state: null,
  });
  for (const id of [page, record]) {
    const single = (await snapshot(id, ownerHeaders)).json();
    expect(states.get(id)!.revision).toBe(single.revision);
    expect(new YDoc(states.get(id)!.state).getObject()).toEqual(single.content);
  }

  expect((await snapshots([page], {})).statusCode).toBe(401);
  expect((await snapshots([], ownerHeaders)).statusCode).toBe(400);
  expect(
    (
      await snapshots(
        Array.from({ length: 51 }, () => generateId(IdType.Page)),
        ownerHeaders
      )
    ).statusCode
  ).toBe(400);

  // A guest sees a part of a shared page, never the state behind it.
  const all = [page, record, privatePage];
  expect((await snapshots(all, guestHeaders)).json()).toEqual({
    snapshots: [],
  });
  expect((await grant(true)).statusCode).toBe(200);
  try {
    expect((await snapshots(all, guestHeaders)).json()).toEqual({
      snapshots: [],
    });
  } finally {
    expect((await grant(false)).statusCode).toBe(200);
  }
});

it('returns only the current revision for a readable body and null for a page without a document', async () => {
  const {
    page,
    emptyPage,
    otherPage,
    ownerHeaders,
    guestHeaders,
    revision,
    grant,
  } = fixture;
  const present = await presence(page, ownerHeaders);
  expect(present.statusCode).toBe(200);
  expect(present.headers['cache-control']).toBe('private, no-store');
  expect(present.json()).toEqual({ revision });

  const empty = await presence(emptyPage, ownerHeaders);
  expect(empty.statusCode).toBe(200);
  expect(empty.json()).toEqual({ revision: null });

  expect((await presence(page, {})).statusCode).toBe(401);
  expect((await presence(otherPage, ownerHeaders)).statusCode).toBe(404);
  const missingId = generateId(IdType.Page);
  const missing = await presence(missingId, guestHeaders);
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toEqual({
    code: ApiErrorCode.NotFound,
    message: 'Document is unavailable.',
  });
  const missingSnapshot = await snapshot(missingId, guestHeaders);
  expect(missingSnapshot.statusCode).toBe(404);
  expect(missing.json()).toEqual(missingSnapshot.json());
  const privateBody = await presence(page, guestHeaders);
  expect(privateBody.statusCode).toBe(404);
  expect(privateBody.json()).toEqual(missing.json());

  expect((await grant(true)).statusCode).toBe(200);
  try {
    const shared = await presence(page, guestHeaders);
    expect(shared.statusCode).toBe(200);
    expect(shared.json()).toEqual({ revision });
  } finally {
    expect((await grant(false)).statusCode).toBe(200);
  }
  const revoked = await presence(page, guestHeaders);
  expect(revoked.statusCode).toBe(404);
  expect(revoked.json()).toEqual(missing.json());
});

it('applies live share boundaries before returning bodies, snippets or cursors', async () => {
  const { page, db, record, privatePage, nested, guestHeaders, grant } =
    fixture;
  const missing = generateId(IdType.Page);
  expect((await snapshot(page, guestHeaders)).statusCode).toBe(404);
  expect((await search({ q: 'orbit' }, guestHeaders)).json()).toEqual({
    results: [],
    nextCursor: null,
  });
  expect((await grant(true)).statusCode).toBe(200);
  try {
    const shared = await snapshot(page, guestHeaders);
    expect(shared.statusCode).toBe(200);
    expect(shared.json()).toEqual({
      id: page,
      kind: 'page',
      mode: 'shared',
      state: null,
      offlineAllowed: true,
      revision: fixture.revision,
      content: body(page, 'An ORBIT appears in this body'),
    });
    expect((await snapshot(record, guestHeaders)).json()).toMatchObject({
      id: record,
      kind: 'record',
      mode: 'shared',
      state: null,
    });
    for (const id of [privatePage, nested]) {
      const denied = await snapshot(id, guestHeaders);
      expect(denied.statusCode).toBe(404);
      expect(denied.body).toBe((await snapshot(missing, guestHeaders)).body);
    }

    const first = await search({ q: '  ORBIT  ', limit: 1 }, guestHeaders);
    expect(first.statusCode).toBe(200);
    expect(first.headers['cache-control']).toBe('private, no-store');
    const a = first.json();
    expect(a.results).toHaveLength(1);
    expect(a.nextCursor).toMatch(/^[\w-]+\.[\w-]{43}$/);
    expect(
      (await search({ q: 'other query', cursor: a.nextCursor }, guestHeaders))
        .statusCode
    ).toBe(400);
    const tampered = a.nextCursor.replace(/.$/, (last: string) =>
      last === 'A' ? 'B' : 'A'
    );
    expect(
      (await search({ q: 'orbit', cursor: tampered }, guestHeaders)).statusCode
    ).toBe(400);
    const b = (
      await search({ q: 'orbit', limit: 1, cursor: a.nextCursor }, guestHeaders)
    ).json();
    expect(b.nextCursor).toBeNull();
    expect([...a.results, ...b.results]).toEqual(
      [
        {
          id: page,
          kind: 'page',
          name: 'Shared page',
          snippet: 'An ORBIT appears in this body',
          shared: { pageId: page, databaseId: null },
        },
        {
          id: record,
          kind: 'record',
          name: 'Shared record',
          snippet: 'Record orbit',
          shared: { pageId: page, databaseId: db },
        },
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
    expect(
      (await search({ q: 'reference-token' }, guestHeaders)).json()
    ).toEqual({
      results: [],
      nextCursor: null,
    });
  } finally {
    expect((await grant(false)).statusCode).toBe(200);
  }
  expect((await snapshot(page, guestHeaders)).statusCode).toBe(404);
  expect((await search({ q: 'orbit' }, guestHeaders)).json()).toEqual({
    results: [],
    nextCursor: null,
  });
});

it('scopes lookups to the requested workspace and rejects unauthorized or invalid requests', async () => {
  const { page, privatePage, otherPage, other, ownerHeaders, guestHeaders } =
    fixture;
  expect((await snapshot(page, {})).statusCode).toBe(401);
  expect((await search({ q: 'orbit' }, {})).statusCode).toBe(401);
  expect((await snapshot(page, guestHeaders, other.id)).statusCode).toBe(403);
  expect(
    (await search({ q: 'orbit' }, guestHeaders, other.id)).statusCode
  ).toBe(403);
  expect((await snapshot(page, ownerHeaders, other.id)).statusCode).toBe(404);
  expect((await snapshot(otherPage, ownerHeaders)).statusCode).toBe(404);
  const own = (await search({ q: 'orbit' }, ownerHeaders)).json();
  expect(own.results.map((hit: { id: string }) => hit.id)).toContain(
    privatePage
  );
  expect(own.results.map((hit: { id: string }) => hit.id)).not.toContain(
    otherPage
  );
  const first = (await search({ q: 'orbit', limit: 1 }, ownerHeaders)).json();
  expect(first.nextCursor).toBeTruthy();
  expect(
    (
      await search(
        { q: 'orbit', cursor: first.nextCursor },
        ownerHeaders,
        other.id
      )
    ).statusCode
  ).toBe(400);
  expect((await search({ q: 'orbit' }, ownerHeaders, other.id)).json()).toEqual(
    {
      results: [
        {
          id: otherPage,
          kind: 'page',
          name: 'Other fixture title',
          snippet: 'Cross-workspace orbit',
        },
      ],
      nextCursor: null,
    }
  );

  for (const payload of [
    { q: ' ' },
    { q: 'x'.repeat(121) },
    { q: 'orbit', limit: 26 },
    { q: 'orbit', cursor: '../elsewhere' },
  ]) {
    expect((await search(payload, ownerHeaders)).statusCode).toBe(400);
  }
  const literal = await search({ q: 'or%' }, ownerHeaders);
  expect(literal.json()).toEqual({ results: [], nextCursor: null });
  expect(
    await database
      .selectFrom('documents')
      .select('revision')
      .where('id', '=', page)
      .executeTakeFirst()
  ).toEqual({ revision: fixture.revision });
});

it('honors live group page and Space grants, and follows a reparented body', async () => {
  const {
    workspace,
    page,
    privatePage,
    context,
    reader,
    ownerHeaders,
    guestHeaders,
  } = fixture;
  const manage = (action: GroupAction) =>
    app.inject({
      method: 'POST',
      url: `${fixture.prefix(workspace.id)}/groups/manage`,
      headers: ownerHeaders,
      payload: action,
    });
  const created = await manage({
    action: 'create',
    name: 'Body readers',
    description: '',
  });
  expect(created.statusCode, created.body).toBe(200);
  const { groupId } = created.json<{ groupId: string }>();
  expect(
    (await manage({ action: 'member.add', groupId, targetUserId: reader.id }))
      .statusCode
  ).toBe(200);
  expect(
    (
      await manage({
        action: 'grant.set',
        groupId,
        targetId: page,
        role: 'viewer',
      })
    ).statusCode
  ).toBe(200);
  expect((await snapshot(page, guestHeaders)).json().mode).toBe('shared');
  expect((await snapshot(privatePage, guestHeaders)).statusCode).toBe(404);
  expect(
    (
      await manage({
        action: 'grant.set',
        groupId,
        targetId: context.rootId,
        role: 'viewer',
      })
    ).statusCode
  ).toBe(200);
  expect((await snapshot(page, guestHeaders)).json().mode).toBe('crdt');
  expect((await snapshot(privatePage, guestHeaders)).json().mode).toBe('crdt');

  const destination = await createSpaceNode(context);
  const { attributes } = await database
    .selectFrom('nodes')
    .select('attributes')
    .where('id', '=', privatePage)
    .executeTakeFirstOrThrow();
  await database
    .updateTable('nodes')
    .set({
      attributes: JSON.stringify({ ...attributes, parentId: destination }),
    })
    .where('id', '=', privatePage)
    .execute();
  try {
    expect((await snapshot(privatePage, guestHeaders)).statusCode).toBe(404);
    const hits = (await search({ q: 'private orbit' }, guestHeaders)).json();
    expect(hits).toEqual({ results: [], nextCursor: null });
    expect((await snapshot(privatePage, ownerHeaders)).statusCode).toBe(200);
  } finally {
    await database
      .updateTable('nodes')
      .set({ attributes: JSON.stringify(attributes) })
      .where('id', '=', privatePage)
      .execute();
    expect(
      (
        await manage({
          action: 'member.remove',
          groupId,
          targetUserId: reader.id,
        })
      ).statusCode
    ).toBe(200);
  }
  expect((await snapshot(page, guestHeaders)).statusCode).toBe(404);
  expect((await search({ q: 'orbit' }, guestHeaders)).json()).toEqual({
    results: [],
    nextCursor: null,
  });
});

it('finds a selective match beyond the former 64-document scan window', async () => {
  const { ownerHeaders, context } = fixture;
  const ids = Array.from(
    { length: 65 },
    (_, index) => `window-${String(index).padStart(3, '0')}`
  );
  const now = new Date();
  await database
    .insertInto('nodes')
    .values(
      ids.map((id) => ({
        id,
        workspace_id: context.workspaceId,
        root_id: context.rootId,
        revision: '1',
        attributes: JSON.stringify({
          type: 'page',
          parentId: context.rootId,
          name: id,
        }),
        created_at: now,
        created_by: context.userId,
      }))
    )
    .execute();
  await database
    .insertInto('documents')
    .values(
      ids.map((id) => ({
        id,
        workspace_id: context.workspaceId,
        revision: '1',
        content: JSON.stringify(
          body(id, id === ids.at(-1) ? 'terminal-match' : 'unrelated')
        ),
        created_at: now,
        created_by: context.userId,
      }))
    )
    .execute();
  await refreshBodySearch();
  const response = await search({ q: 'terminal-match' }, ownerHeaders);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    results: [
      {
        id: ids.at(-1),
        kind: 'page',
        name: ids.at(-1),
        snippet: 'terminal-match',
      },
    ],
    nextCursor: null,
  });
});

const ids = (response: Awaited<ReturnType<typeof search>>) => {
  expect(response.statusCode, response.body).toBe(200);
  return response.json().results.map((hit: { id: string }) => hit.id);
};

it('finds pages, databases and rows by name before bodies, one page of results at a time', async () => {
  const { ownerHeaders, context, page } = fixture;
  const at = (day: number) => new Date(Date.UTC(2026, 0, day));
  const named = async (name: string, day: number) => {
    const id = await createPageNode({
      ...context,
      parentId: context.rootId,
      name,
    });
    await database
      .updateTable('nodes')
      .set({ updated_at: at(day) })
      .where('id', '=', id)
      .execute();
    return id;
  };
  const bodyOnly = await named('Unrelated', 9);
  const inside = await named('春の星図', 8);
  const older = await named('星図の控え', 2);
  const newer = await named('星図の一覧', 3);
  const exact = await named('星図', 1);
  const databaseId = generateId(IdType.Database);
  const rowId = generateId(IdType.Record);
  await createNode({
    ...context,
    nodeId: databaseId,
    attributes: {
      type: 'database',
      parentId: page,
      fields: {},
      name: '星図の台帳',
    },
  });
  await createNode({
    ...context,
    nodeId: rowId,
    attributes: {
      type: 'record',
      parentId: databaseId,
      databaseId,
      fields: {},
      name: '星図の行',
    },
  });
  // A page found by its name does not come again for its body.
  for (const id of [bodyOnly, exact])
    await createDocument({
      ...context,
      nodeId: id,
      content: body(id, '本文の星図'),
    });
  await refreshBodySearch();

  const all = [rowId, databaseId, newer, older];
  const found = await search({ q: '星図', databases: true }, ownerHeaders);
  expect(ids(found)).toEqual([exact, ...all, inside, bodyOnly]);
  expect(found.json().nextCursor).toBeNull();
  expect(found.json().results[0]).toEqual({
    id: exact,
    kind: 'page',
    name: '星図',
    snippet: '',
  });
  expect(found.json().results[2].kind).toBe('database');
  expect(found.json().results.at(-1).snippet).toBe('本文の星図');

  for (const limit of [1, 2, 3, 6]) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const next = await search(
        { q: '星図', databases: true, limit, cursor },
        ownerHeaders
      );
      seen.push(...ids(next));
      cursor = next.json().nextCursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(ids(found));
  }

  // An app from before databases were found cannot read a result of that kind.
  expect(ids(await search({ q: '星図' }, ownerHeaders))).not.toContain(
    databaseId
  );
  // One character reads names only.
  expect(ids(await search({ q: '図' }, ownerHeaders))).toEqual([
    rowId,
    inside,
    newer,
    older,
    exact,
  ]);
  expect(ids(await search({ q: '%図' }, ownerHeaders))).toEqual([]);
});

it('never tells a name, or that one exists, to a person who cannot open it', async () => {
  const {
    page,
    db,
    record,
    nested,
    privatePage,
    otherPage,
    ownerHeaders,
    guestHeaders,
    grant,
  } = fixture;
  const nothing = { results: [], nextCursor: null };
  const names = ['Shared page', 'Shared database', 'Shared record'];
  const hidden = ['Private fixture', 'Unshared nested', 'Unshared folder'];
  const asGuest = async (q: string) =>
    (await search({ q, databases: true, limit: 1 }, guestHeaders)).json();
  for (const q of [...names, ...hidden, 'a']) {
    expect(await asGuest(q)).toEqual(nothing);
  }
  expect((await grant(true)).statusCode).toBe(200);
  try {
    expect((await asGuest('Shared page')).results).toEqual([
      {
        id: page,
        kind: 'page',
        name: 'Shared page',
        snippet: '',
        shared: { pageId: page, databaseId: null },
      },
    ]);
    expect((await asGuest('Shared database')).results).toEqual([
      {
        id: db,
        kind: 'database',
        name: 'Shared database',
        snippet: '',
        shared: { pageId: page, databaseId: db },
      },
    ]);
    expect((await asGuest('Shared record')).results).toEqual([
      {
        id: record,
        kind: 'record',
        name: 'Shared record',
        snippet: '',
        shared: { pageId: page, databaseId: db },
      },
    ]);
    // No cursor either: it would say that something more matches.
    for (const q of hidden) expect(await asGuest(q)).toEqual(nothing);
    const seen = ids(
      await search({ q: 'e', databases: true, limit: 25 }, guestHeaders)
    );
    expect(seen).toEqual(expect.arrayContaining([page, db, record]));
    for (const id of [nested, privatePage, otherPage])
      expect(seen).not.toContain(id);
  } finally {
    expect((await grant(false)).statusCode).toBe(200);
  }
  for (const q of names) expect(await asGuest(q)).toEqual(nothing);
  expect(ids(await search({ q: 'Private fixture' }, ownerHeaders))).toEqual([
    privatePage,
  ]);
  expect(ids(await search({ q: 'Other fixture' }, ownerHeaders))).toEqual([]);
});

it('matches two and three literal Unicode characters across formatting leaves', async () => {
  const { ownerHeaders, context } = fixture;
  const id = await createPageNode({
    ...context,
    parentId: context.rootId,
    name: 'Unicode body',
  });
  const content = body(id, 'ignored');
  content.blocks.paragraph!.content = [
    { type: 'text', text: '序文東京', marks: [{ type: 'bold' }] },
    { type: 'text', text: '駅の Café %_ 🛰️ abc / bcd / cde' },
  ];
  await createDocument({ ...context, nodeId: id, content });
  await refreshBodySearch();
  for (const q of ['東京', '東京駅', 'CAFÉ', 'fé', '%_', '🛰️']) {
    const result = await search({ q }, ownerHeaders);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({
      results: [
        {
          id,
          kind: 'page',
          name: 'Unicode body',
          snippet: '序文東京駅の Café %_ 🛰️ abc / bcd / cde',
        },
      ],
      nextCursor: null,
    });
  }
  expect((await search({ q: '東\0京' }, ownerHeaders)).statusCode).toBe(400);
  for (const q of ['東', '🛰']) {
    const result = await search({ q }, ownerHeaders);
    expect(result.json()).toEqual({ results: [], nextCursor: null });
  }
  for (const q of ['駅東', 'abcde']) {
    const result = await search({ q }, ownerHeaders);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ results: [], nextCursor: null });
  }
});

it('refreshes new terms later and never returns stale snippets or deleted documents', async () => {
  const { ownerHeaders, context } = fixture;
  const id = await createPageNode({
    ...context,
    parentId: context.rootId,
    name: 'Asynchronous index',
  });
  await createDocument({
    ...context,
    nodeId: id,
    content: body(id, 'stale-hit-alder'),
  });
  await refreshBodySearch();
  const hits = async (q: string) => {
    const response = await search({ q }, ownerHeaders);
    expect(response.statusCode, response.body).toBe(200);
    return response.json().results;
  };
  expect(await hits('stale-hit-alder')).toHaveLength(1);

  for (const term of ['intermediate-beech', 'latest-hit-cedar']) {
    expect(
      await updateDocument({
        ...context,
        documentId: id,
        updater: () => body(id, term),
      })
    ).not.toBeNull();
  }
  expect(await hits('stale-hit-alder')).toEqual([]);
  expect(await hits('latest-hit-cedar')).toEqual([]);
  await refreshBodySearch();
  expect(await hits('intermediate-beech')).toEqual([]);
  expect(await hits('latest-hit-cedar')).toEqual([
    {
      id,
      kind: 'page',
      name: 'Asynchronous index',
      snippet: 'latest-hit-cedar',
    },
  ]);

  const edit = (text: string) =>
    updateDocument({
      ...context,
      documentId: id,
      updater: () => body(id, text),
    });
  expect(await edit('interrupted-maple')).not.toBeNull();
  const refresh = await database.transaction().execute(async (trx) => {
    await sql`
      select id from public.body_search_documents where id = ${id} for update
    `.execute(trx);
    // Hold the old projection row until the worker starts writing its
    // snapshot. The next editor must still be able to commit.
    const processing = Promise.allSettled([refreshBodySearchBatch()]);
    await expect
      .poll(
        async () => {
          const status = await sql<{ waiting: boolean }>`
        select exists (
          select 1 from pg_stat_activity
          where pid <> pg_backend_pid() and datname = current_database()
            and wait_event_type = 'Lock'
            and query like '%insert into public.body_search_documents as p%'
        ) as waiting
      `.execute(database);
          return status.rows[0]?.waiting;
        },
        { timeout: 10_000, interval: 20 }
      )
      .toBe(true);
    expect(await edit('concurrent-oak')).not.toBeNull();
    return { processing };
  });
  expect(await refresh.processing).toEqual([
    { status: 'fulfilled', value: true },
  ]);
  expect(await hits('interrupted-maple')).toEqual([]);
  expect(await hits('concurrent-oak')).toEqual([]);
  await refreshBodySearch();
  expect(await hits('concurrent-oak')).toHaveLength(1);

  await database.deleteFrom('documents').where('id', '=', id).execute();
  expect(await hits('concurrent-oak')).toEqual([]);
  await refreshBodySearch();
  expect(await hits('concurrent-oak')).toEqual([]);
});
