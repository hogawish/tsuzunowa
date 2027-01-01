import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  type AccountSyncOutput,
  generateId,
  getNodeModel,
  type GroupAction,
  IdType,
  MutationStatus,
  type NodeAttributes,
  richTextContentSchema,
} from '@colanode/core';
import { decodeState, encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { nodeCleanHandler } from '@colanode/server/jobs/node-clean';
import { config } from '@colanode/server/lib/config';
import {
  getUserGrantRoles,
  getUserSpaceGroupRoles,
} from '@colanode/server/lib/groups';
import {
  createNode,
  fetchNode,
  fetchNodeUpdates,
} from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import { refreshBodySearch } from '../helpers/body-search';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createFileNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(async () => {
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await app.ready();
});
afterAll(() => app.close());

/**
 * Space: Given › Folder › Table › Row › Page in a row, and Beside › its Table.
 * Everybody but Outside can see the space, and nobody but Manager edits it.
 */
const setup = async () => {
  const account = await createAccount({ name: 'Manager' });
  const { id: workspaceId } = await createWorkspace({ createdBy: account.id });
  const base = `/client/v1/workspaces/${workspaceId}`;
  const person = async (name: string, role: 'owner' | 'guest' = 'guest') => {
    const own = role === 'owner' ? account : await createAccount({ name });
    const user = await createUser({ account: own, workspaceId, role });
    const { token } = await createDevice({ accountId: own.id });
    return { id: user.id, headers: buildAuthHeader(token) };
  };
  const manager = await person('Manager', 'owner');
  const reader = await person('Reader');
  const other = await person('Other');
  const outside = await person('Outside');
  const add = async (type: IdType, rootId: string | null, value: object) => {
    const nodeId = generateId(type);
    expect(
      await createNode({
        workspaceId,
        userId: manager.id,
        nodeId,
        rootId: rootId ?? nodeId,
        attributes: value as NodeAttributes,
      })
    ).toBe(true);
    return nodeId;
  };
  const space = await add(IdType.Space, null, {
    type: 'space',
    name: 'Space',
    visibility: 'private',
    collaborators: {
      [manager.id]: 'admin',
      [reader.id]: 'viewer',
      [other.id]: 'viewer',
    },
  });
  const page = (name: string, parentId: string) =>
    add(IdType.Page, space, { type: 'page', name, parentId });
  const table = (parentId: string) =>
    add(IdType.Database, space, {
      type: 'database',
      name: 'Table',
      parentId,
      fields: {},
    });
  const row = (databaseId: string) =>
    add(IdType.Record, space, {
      type: 'record',
      name: 'Row',
      parentId: databaseId,
      databaseId,
      fields: {},
    });
  const given = await page('Given', space);
  const folder = await add(IdType.Folder, space, {
    type: 'folder',
    name: 'Folder',
    parentId: given,
  });
  const database_ = await table(folder);
  const record = await row(database_);
  const rowPage = await page('Page in a row', record);
  const beside = await page('Beside', space);
  const besideTable = await table(beside);
  const besideRow = await row(besideTable);

  type Person = typeof reader;
  const mutate = async (who: Person, mutation: object) => {
    const response = await app.inject({
      method: 'POST',
      url: `${base}/mutations/`,
      headers: who.headers,
      payload: { mutations: [mutation] },
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ results: { status: MutationStatus }[] }>()
      .results[0]!.status;
  };
  const change = async (who: Person, nodeId: string, value: object) => {
    const node = (await fetchNode(nodeId))!;
    const state = new YDoc();
    for (const update of await fetchNodeUpdates(nodeId))
      state.applyUpdate(update.data);
    const delta = state.update(getNodeModel(node.type).attributesSchema, {
      ...node.attributes,
      ...value,
    } as NodeAttributes)!;
    const createdAt = new Date().toISOString();
    return mutate(who, {
      id: generateId(IdType.Mutation),
      type: 'node.update',
      createdAt,
      data: {
        nodeId,
        updateId: generateId(IdType.Update),
        createdAt,
        data: encodeState(delta),
      },
    });
  };
  const make = (who: Person, type: IdType, attributes: object) =>
    mutate(
      who,
      buildCreateNodeMutation({
        nodeId: generateId(type),
        attributes: attributes as NodeAttributes,
      })
    );
  const makePage = (who: Person, parentId: string) =>
    make(who, IdType.Page, { type: 'page', name: 'New', parentId });
  const makeRow = (who: Person, parentId: string, databaseId = parentId) =>
    make(who, IdType.Record, {
      type: 'record',
      name: 'New',
      parentId,
      databaseId,
      fields: {},
    });
  const write = (who: Person, documentId: string) => {
    const state = new YDoc();
    const id = generateId(IdType.Block);
    const delta = state.update(richTextContentSchema, {
      type: 'rich_text',
      blocks: {
        [id]: {
          id,
          parentId: documentId,
          index: 'a0',
          type: 'paragraph',
          content: [{ type: 'text', text: 'Text' }],
        },
      },
    })!;
    const createdAt = new Date().toISOString();
    return mutate(who, {
      id: generateId(IdType.Mutation),
      type: 'document.update',
      createdAt,
      data: {
        documentId,
        updateId: generateId(IdType.Update),
        createdAt,
        data: encodeState(delta),
      },
    });
  };
  const remove = (who: Person, nodeId: string) =>
    mutate(who, {
      id: generateId(IdType.Mutation),
      type: 'node.delete',
      createdAt: new Date().toISOString(),
      data: { nodeId, rootId: space, deletedAt: new Date().toISOString() },
    });
  const share = (pageId: string, viewerId: string, value: object = {}) =>
    app.inject({
      method: 'PUT',
      url: `${base}/page-shares/${pageId}/viewers`,
      headers: manager.headers,
      payload: { viewerId, enabled: true, ...value },
    });
  const viewers = async () =>
    (
      await app.inject({
        url: `${base}/page-shares/${given}/viewers`,
        headers: manager.headers,
      })
    ).json<{
      viewers: { id: string; includeEverything: boolean; seesSpace: boolean }[];
    }>().viewers;
  const manage = (action: GroupAction) =>
    app.inject({
      method: 'POST',
      url: `${base}/groups/manage`,
      headers: manager.headers,
      payload: action,
    });
  const pageRoles = async (who: Person) => {
    const response = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/sync',
      headers: who.headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response
      .json<AccountSyncOutput>()
      .workspaces.find(({ id }) => id === workspaceId)!.user.pageRoles;
  };
  /** Whatever editing below a page can start with, by how it is asked for. */
  const editsBelow = async (who: Person) => ({
    page: await change(who, given, { name: generateId(IdType.Page) }),
    folder: await change(who, folder, { name: generateId(IdType.Page) }),
    database: await change(who, database_, { name: generateId(IdType.Page) }),
    row: await change(who, record, { name: generateId(IdType.Page) }),
    rowPage: await change(who, rowPage, { name: generateId(IdType.Page) }),
    body: await write(who, rowPage),
    newPage: await makePage(who, folder),
    newRow: await makeRow(who, database_),
  });
  const editsBeside = async (who: Person) => ({
    page: await change(who, beside, { name: generateId(IdType.Page) }),
    row: await change(who, besideRow, { name: generateId(IdType.Page) }),
    body: await write(who, beside),
    newPage: await makePage(who, space),
    newRow: await makeRow(who, besideTable),
    space: await change(who, space, { name: 'Taken' }),
  });
  return {
    workspaceId,
    space,
    given,
    folder,
    table: database_,
    record,
    rowPage,
    beside,
    besideTable,
    manager,
    reader,
    other,
    outside,
    change,
    write,
    makeRow,
    makePage,
    remove,
    share,
    viewers,
    manage,
    pageRoles,
    editsBelow,
    editsBeside,
  };
};

const every = (results: object, status: MutationStatus) =>
  Object.fromEntries(Object.keys(results).map((key) => [key, status]));

/** What is new is answered as created, and the rest as done. */
const allDone = (results: object) => ({
  ...every(results, MutationStatus.OK),
  newPage: MutationStatus.CREATED,
  newRow: MutationStatus.CREATED,
});

describe('a page share that reaches everything below', () => {
  it('keeps Space sync closed to page-only recipients by default', async () => {
    const f = await setup();
    expect((await f.share(f.given, f.outside.id)).statusCode).toBe(200);
    const base = `/client/v1/workspaces/${f.workspaceId}`;
    const states = async (headers: typeof f.outside.headers) => {
      const response = await app.inject({
        method: 'POST',
        url: `${base}/node-states`,
        headers,
        payload: { ids: [f.given, f.folder, f.record, f.besideTable] },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response
        .json<{ states: { id: string }[] }>()
        .states.map(({ id }) => id)
        .sort();
    };

    expect(await states(f.outside.headers)).toEqual([]);
    const partial = await app.inject({
      method: 'POST',
      url: `${base}/partial-sync/v1`,
      headers: f.outside.headers,
      payload: { rootId: f.space, stream: 'nodes' },
    });
    expect(partial.json()).toEqual({ status: 'unavailable' });
    // A retained flag can exist after the recipient loses Space access.
    await database
      .updateTable('page_shares')
      .set({ include_everything: true })
      .where('page_id', '=', f.given)
      .where('viewer_id', '=', f.outside.id)
      .execute();

    expect(await states(f.outside.headers)).toEqual([]);
    expect(await states(f.reader.headers)).toEqual(
      [f.given, f.folder, f.record, f.besideTable].sort()
    );
    const legacy = await app.inject({
      url: `${base}/page-shares/${f.given}`,
      headers: f.outside.headers,
    });
    expect(legacy.statusCode, legacy.body).toBe(200);
  });

  it('delivers only confirmed page scope and invalidates its cursor on archive or revocation', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      expect((await f.share(f.given, f.outside.id)).statusCode).toBe(200);
      const base = `/client/v1/workspaces/${f.workspaceId}`;
      const pendingFile = (parentId: string) =>
        createFileNode({
          workspaceId: f.workspaceId,
          userId: f.manager.id,
          parentId,
          rootId: f.space,
          size: 1,
        });
      const [sharedFile, hiddenFile] = await Promise.all([
        pendingFile(f.folder),
        pendingFile(f.beside),
      ]);
      const read = async (payload: object = {}) => {
        const response = await app.inject({
          method: 'POST',
          url: `${base}/partial-sync/v1`,
          headers: f.outside.headers,
          payload: { rootId: f.space, stream: 'nodes', ...payload },
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{
          status: string;
          generation: string;
          anchors: string[];
          cursor: string;
          items: { id: string; state: string | null }[];
        }>();
      };
      const grant = () =>
        database
          .updateTable('page_shares')
          .where('page_id', '=', f.given)
          .where('viewer_id', '=', f.outside.id);

      await grant().set({ include_everything: true }).execute();
      expect(await read()).toEqual({ status: 'unavailable' });
      expect(await read({ rootId: f.besideTable })).toEqual({
        status: 'unavailable',
      });
      const wrongRole = await f.share(f.given, f.outside.id, {
        includeEverything: true,
        confirmPartialSync: 'editor',
      });
      expect(wrongRole.statusCode).toBe(404);
      expect(await read()).toEqual({ status: 'unavailable' });
      const confirmed = await f.share(f.given, f.outside.id, {
        includeEverything: true,
        confirmPartialSync: 'viewer',
      });
      expect(confirmed.statusCode, confirmed.body).toBe(200);

      const first = await read();
      expect(first.status).toBe('ok');
      expect(first.anchors).toEqual([f.given]);
      const ids = first.items.map(({ id }) => id);
      expect(ids).toEqual(
        expect.arrayContaining([f.given, f.folder, f.table, f.record])
      );
      expect(ids).not.toContain(f.besideTable);
      expect(ids).not.toContain(f.space);
      expect(ids).toContain(sharedFile);
      expect(ids).not.toContain(hiddenFile);
      const fileAccess = (fileId: string) =>
        app.inject({
          url: `${base}/files/${fileId}/download-permission`,
          headers: f.outside.headers,
        });
      expect((await fileAccess(sharedFile)).statusCode).toBe(400);
      expect((await fileAccess(hiddenFile)).statusCode).toBe(404);
      const titleSearch = async (query: string) =>
        (
          await app.inject({
            method: 'POST',
            url: `${base}/partial-sync/v1/search`,
            headers: f.outside.headers,
            payload: { rootId: f.space, query },
          })
        ).json();
      expect(await titleSearch('page in a row')).toEqual({
        results: [{ id: f.rowPage, kind: 'page', name: 'Page in a row' }],
      });
      expect(await titleSearch('Beside')).toEqual({ results: [] });
      const openShared = (path: string) =>
        app.inject({
          url: `${base}/page-shares/${path}`,
          headers: f.outside.headers,
        });
      const rowPage = await openShared(f.rowPage);
      expect(rowPage.statusCode, rowPage.body).toBe(200);
      expect(rowPage.json()).toMatchObject({
        name: 'Page in a row',
        canEdit: false,
        location: { spaceName: null, ancestorNames: ['Given', 'Folder'] },
      });
      expect((await openShared(f.beside)).statusCode).toBe(404);
      const treeDatabase = await openShared(`${f.given}/databases/${f.table}`);
      expect(treeDatabase.statusCode, treeDatabase.body).toBe(200);
      expect(treeDatabase.json().nodes).toMatchObject([{ id: f.record }]);
      const anchor = first.items.find(({ id }) => id === f.given)?.state;
      if (!anchor) throw new Error('Expected the shared page checkpoint');
      expect(new YDoc(decodeState(anchor)).getObject()).toMatchObject({
        name: 'Given',
        parentId: f.space,
      });
      expect(await f.change(f.manager, f.given, { name: 'Current name' })).toBe(
        MutationStatus.OK
      );
      const changed = await read({
        generation: first.generation,
        after: first.cursor,
      });
      expect(changed.generation).toBe(first.generation);
      expect(changed.items.map(({ id }) => id)).toEqual([f.given]);
      const updated = changed.items[0]?.state;
      if (!updated) throw new Error('Expected the updated checkpoint');
      expect(
        Buffer.from(decodeState(updated)).includes(Buffer.from('Given'))
      ).toBe(false);
      expect(new YDoc(decodeState(updated)).getObject()).toMatchObject({
        name: 'Current name',
      });
      expect(
        await f.change(f.manager, f.beside, { name: 'Unshared update' })
      ).toBe(MutationStatus.OK);
      const gap = await read({
        generation: changed.generation,
        after: changed.cursor,
      });
      expect(gap.items).toEqual([]);
      expect(BigInt(gap.cursor) > BigInt(changed.cursor)).toBe(true);

      expect(await f.write(f.manager, f.rowPage)).toBe(MutationStatus.OK);
      expect(await f.write(f.manager, f.beside)).toBe(MutationStatus.OK);
      const documents = await read({ stream: 'documents' });
      expect(documents.items.map(({ id }) => id)).toEqual([f.rowPage]);
      expect(documents.items[0]?.state).toEqual(expect.any(String));
      const hidden = await app.inject({
        method: 'POST',
        url: `${base}/node-states`,
        headers: f.outside.headers,
        payload: { ids: [f.space, f.besideTable, generateId(IdType.Page)] },
      });
      expect(hidden.json()).toEqual({ states: [] });

      await database
        .insertInto('node_archives')
        .values({
          node_id: f.folder,
          workspace_id: f.workspaceId,
          archived_at: new Date(),
          archived_by: f.manager.id,
        })
        .execute();
      const reset = await read({
        generation: gap.generation,
        after: gap.cursor,
      });
      expect(reset).toEqual({
        status: 'reset',
        generation: expect.any(String),
      });
      expect(reset.generation).not.toBe(first.generation);
      expect((await read()).items.map(({ id }) => id)).toEqual([f.given]);
      expect((await openShared(f.rowPage)).statusCode).toBe(404);
      expect((await fileAccess(sharedFile)).statusCode).toBe(404);
      expect(await titleSearch('page in a row')).toEqual({ results: [] });
      expect(
        (await openShared(`${f.given}/databases/${f.table}`)).statusCode
      ).toBe(404);

      await grant().set({ include_everything: false }).execute();
      expect(await read({ generation: reset.generation })).toEqual({
        status: 'unavailable',
      });
      await grant().set({ include_everything: true }).execute();
      expect(await read()).toEqual({ status: 'unavailable' });
      const available = await app.inject({
        url: `${base}/partial-sync/v1/roots`,
        headers: f.outside.headers,
      });
      expect(available.json()).toEqual({ roots: [] });
    } finally {
      config.partialPageSync = original;
    }
  });

  it('lets a person who sees the space edit below the page and nowhere else', async () => {
    const f = await setup();
    const everything = { includeEverything: true };
    expect((await f.share(f.given, f.reader.id, everything)).statusCode).toBe(
      200
    );
    // A share starts with viewing alone.
    const viewed = await f.editsBelow(f.reader);
    expect(viewed).toEqual(every(viewed, MutationStatus.FORBIDDEN));

    await f.share(f.given, f.reader.id, { role: 'editor' });
    expect(await f.pageRoles(f.reader)).toEqual({ [f.given]: 'editor' });
    const below = await f.editsBelow(f.reader);
    expect(below).toEqual(allDone(below));
    const beside = await f.editsBeside(f.reader);
    expect(beside).toEqual(every(beside, MutationStatus.FORBIDDEN));
    // Editors of a space cannot delete these either.
    expect(await f.remove(f.reader, f.folder)).toBe(MutationStatus.FORBIDDEN);
    expect(await f.remove(f.reader, f.given)).toBe(MutationStatus.FORBIDDEN);
    // It is theirs alone.
    const others = await f.editsBelow(f.other);
    expect(others).toEqual(every(others, MutationStatus.FORBIDDEN));

    await f.share(f.given, f.reader.id, { includeEverything: false });
    const ended = await f.editsBelow(f.reader);
    expect(ended).toEqual(every(ended, MutationStatus.FORBIDDEN));
    expect(await f.pageRoles(f.reader)).toBeUndefined();
  });

  it('uses current group membership for an explicitly confirmed share', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      const group = await f.manage({
        action: 'create',
        name: 'Partial readers',
        description: '',
      });
      expect(group.statusCode, group.body).toBe(200);
      const { groupId } = group.json<{ groupId: string }>();
      expect(
        (
          await f.manage({
            action: 'member.add',
            groupId,
            targetUserId: f.outside.id,
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await f.manage({
            action: 'grant.set',
            groupId,
            targetId: f.given,
            role: 'viewer',
          })
        ).statusCode
      ).toBe(200);
      // Model an existing reaching grant. The new delivery still needs explicit consent.
      await database
        .updateTable('workspace_group_grants')
        .set({ include_everything: true })
        .where('group_id', '=', groupId)
        .where('target_id', '=', f.given)
        .execute();
      const roots = async () => {
        const response = await app.inject({
          url: `/client/v1/workspaces/${f.workspaceId}/partial-sync/v1/roots`,
          headers: f.outside.headers,
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{
          roots: { rootId: string; anchors: string[] }[];
        }>().roots;
      };
      expect(await roots()).toEqual([]);
      expect(
        (
          await f.manage({
            action: 'grant.set',
            groupId,
            targetId: f.given,
            includeEverything: true,
            confirmPartialSync: 'viewer',
          })
        ).statusCode
      ).toBe(200);
      expect(await roots()).toMatchObject([
        { rootId: f.space, anchors: [f.given] },
      ]);
      expect(
        (
          await f.manage({
            action: 'member.remove',
            groupId,
            targetUserId: f.outside.id,
          })
        ).statusCode
      ).toBe(200);
      expect(await roots()).toEqual([]);
      expect(
        (
          await f.manage({
            action: 'member.add',
            groupId,
            targetUserId: f.outside.id,
          })
        ).statusCode
      ).toBe(200);
      expect(await roots()).toMatchObject([
        { rootId: f.space, anchors: [f.given] },
      ]);
    } finally {
      config.partialPageSync = original;
    }
  });

  it('finds rows in folders of a shared page, and ends with a restore from the trash', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      const created = await f.manage({
        action: 'create',
        name: 'Readers',
        description: '',
      });
      const { groupId } = created.json<{ groupId: string }>();
      await f.manage({
        action: 'member.add',
        groupId,
        targetUserId: f.outside.id,
      });
      await f.manage({
        action: 'grant.set',
        groupId,
        targetId: f.given,
        role: 'viewer',
      });
      const group = await f.manage({
        action: 'grant.set',
        groupId,
        targetId: f.given,
        includeEverything: true,
        confirmPartialSync: 'viewer',
      });
      expect(group.statusCode, group.body).toBe(200);
      const everything = {
        includeEverything: true,
        confirmPartialSync: 'viewer',
      };
      await f.share(f.given, f.outside.id);
      expect(
        (await f.share(f.given, f.outside.id, everything)).statusCode
      ).toBe(200);
      const base = `/client/v1/workspaces/${f.workspaceId}`;
      const get = async (path: string, who: typeof f.outside) =>
        (
          await app.inject({ url: `${base}/${path}`, headers: who.headers })
        ).json();
      const roots = async () =>
        (await get('partial-sync/v1/roots', f.outside)).roots.length;

      await refreshBodySearch();
      const search = async (q: string) => {
        const response = await app.inject({
          method: 'POST',
          url: `${base}/bodies/search`,
          headers: f.outside.headers,
          payload: { q, databases: true },
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json<{ results: object[] }>().results;
      };
      const shared = { pageId: f.given, databaseId: f.table };
      expect(await search('Table')).toMatchObject([{ id: f.table, shared }]);
      expect(await search('Row')).toMatchObject([
        { id: f.record, shared },
        { id: f.rowPage, shared: { pageId: f.rowPage } },
      ]);
      expect(await search('Beside')).toEqual([]);
      expect((await get('page-shares/mine', f.outside)).pages).toEqual([
        { id: f.given, name: 'Given', partialSync: true },
      ]);

      expect(await roots()).toBe(1);
      expect(await f.remove(f.manager, f.given)).toBe(MutationStatus.OK);
      expect(await roots()).toBe(0);
      const restored = await app.inject({
        method: 'POST',
        url: `${base}/deleted-nodes/restore`,
        headers: f.manager.headers,
        payload: { nodeIds: [f.given] },
      });
      expect(restored.statusCode, restored.body).toBe(200);
      expect(restored.json()).toMatchObject({
        results: [{ nodeId: f.given, status: 'restored' }],
      });
      expect(await roots()).toBe(0);
      // What was shared before is shared as it was, and no further.
      expect((await get(`page-shares/${f.given}`, f.outside)).name).toBe(
        'Given'
      );
      expect((await get(`page-shares/${f.rowPage}`, f.outside)).code).toBe(
        'not_found'
      );
    } finally {
      config.partialPageSync = original;
    }
  });

  it('adds shared pages and records once per ID and rechecks the destination', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      const pageId = generateId(IdType.Page);
      const recordId = generateId(IdType.Record);
      const add = (
        parent: string,
        childId: string,
        kind: 'page' | 'record',
        rootId = f.space
      ) =>
        app.inject({
          method: 'PUT',
          url: `/client/v1/workspaces/${f.workspaceId}/page-shares/${parent}/shared-child/${childId}`,
          headers: f.outside.headers,
          payload: { rootId, kind, name: 'New item' },
        });
      expect((await f.share(f.given, f.outside.id)).statusCode).toBe(200);
      expect(
        (
          await f.share(f.given, f.outside.id, {
            includeEverything: true,
            confirmPartialSync: 'viewer',
          })
        ).statusCode
      ).toBe(200);
      expect((await add(f.folder, pageId, 'page')).statusCode).toBe(403);
      expect(
        (await f.share(f.given, f.outside.id, { role: 'editor' })).statusCode
      ).toBe(200);
      const responses = await Promise.all([
        add(f.folder, pageId, 'page'),
        add(f.folder, pageId, 'page'),
      ]);
      for (const response of responses)
        expect(response.json()).toEqual({ id: pageId });
      expect(await fetchNode(pageId)).toMatchObject({
        parent_id: f.folder,
        created_by: f.outside.id,
      });
      expect((await fetchNodeUpdates(pageId)).length).toBe(1);
      expect((await add(f.table, recordId, 'record')).json()).toEqual({
        id: recordId,
      });
      expect(
        (await add(recordId, generateId(IdType.Page), 'page')).statusCode
      ).toBe(200);
      expect((await add(f.given, pageId, 'page')).statusCode).toBe(409);
      expect(
        (await add(f.besideTable, generateId(IdType.Record), 'record'))
          .statusCode
      ).toBe(403);
      config.partialPageSync = false;
      expect(
        (await add(f.folder, generateId(IdType.Page), 'page')).statusCode
      ).toBe(403);
    } finally {
      config.partialPageSync = original;
    }
  });

  it('adds nothing for who may not, or where it is closed', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      const { groupId } = (
        await f.manage({ action: 'create', name: 'Team', description: '' })
      ).json<{ groupId: string }>();
      const member = (action: 'member.add' | 'member.remove') =>
        f.manage({ action, groupId, targetUserId: f.outside.id });
      await member('member.add');
      const grant = (value: object) =>
        f.manage({
          action: 'grant.set',
          groupId,
          targetId: f.given,
          ...value,
        } as GroupAction);
      await grant({ role: 'viewer' });
      const reach = {
        includeEverything: true,
        confirmPartialSync: 'viewer' as const,
      };
      expect((await grant(reach)).statusCode).toBe(200);
      const add = (
        parent: string,
        kind: 'page' | 'record',
        who = f.outside,
        childId = generateId(kind === 'page' ? IdType.Page : IdType.Record)
      ) =>
        app.inject({
          method: 'PUT',
          url: `/client/v1/workspaces/${f.workspaceId}/page-shares/${parent}/shared-child/${childId}`,
          headers: who.headers,
          payload: { rootId: f.space, kind, name: 'New' },
        });
      const codes = async () => ({
        page: (await add(f.folder, 'page')).statusCode,
        row: (await add(f.table, 'record')).statusCode,
        inRow: (await add(f.record, 'page')).statusCode,
      });
      const all = (code: number) => ({ page: code, row: code, inRow: code });

      expect(await codes()).toEqual(all(403));
      await grant({ role: 'editor' });
      expect(await codes()).toEqual(all(200));
      await member('member.remove');
      expect(await codes()).toEqual(all(403));
      await member('member.add');

      // Only what belongs there, and never the Space itself.
      for (const [parent, kind] of [
        [f.space, 'page'],
        [f.table, 'page'],
        [f.given, 'record'],
        [f.beside, 'page'],
      ] as const)
        expect((await add(parent, kind)).statusCode).toBe(403);

      // An ID belongs to who made it, also once it is gone.
      const taken = generateId(IdType.Page);
      expect((await add(f.folder, 'page', f.outside, taken)).statusCode).toBe(
        200
      );
      await f.share(f.given, f.other.id);
      await f.share(f.given, f.other.id, { role: 'editor' });
      expect((await add(f.folder, 'page', f.other, taken)).statusCode).not.toBe(
        200
      );
      expect(await f.remove(f.manager, taken)).toBe(MutationStatus.OK);
      expect((await add(f.folder, 'page', f.outside, taken)).statusCode).toBe(
        409
      );

      await f.change(f.manager, f.table, { locked: true });
      expect(await codes()).toEqual({ page: 200, row: 403, inRow: 403 });
      await f.change(f.manager, f.table, { locked: false });

      expect(await f.remove(f.manager, f.folder)).toBe(MutationStatus.OK);
      expect(await codes()).toEqual(all(403));
    } finally {
      config.partialPageSync = original;
    }
  });

  it('offers and changes only people and rows that are shared', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      await f.share(f.given, f.outside.id);
      await f.share(f.given, f.outside.id, {
        includeEverything: true,
        confirmPartialSync: 'viewer',
      });
      await f.share(f.given, f.outside.id, { role: 'editor' });
      const field = (id: string, type: string, databaseId?: string) => ({
        [id]: {
          id,
          type,
          name: id,
          index: 'a0',
          ...(databaseId && { databaseId }),
        },
      });
      expect(
        await f.change(f.manager, f.table, {
          fields: {
            ...field('who', 'collaborator'),
            ...field('near', 'relation', f.table),
            ...field('far', 'relation', f.besideTable),
          },
        })
      ).toBe(MutationStatus.OK);
      const besideRow = (
        await database
          .selectFrom('nodes')
          .select('id')
          .where('parent_id', '=', f.besideTable)
          .executeTakeFirstOrThrow()
      ).id;
      const list = (...value: string[]) => ({ type: 'string_array', value });
      expect(
        await f.change(f.manager, f.record, {
          fields: {
            who: list(f.reader.id, f.other.id),
            near: list(besideRow),
            far: list(besideRow),
          },
        })
      ).toBe(MutationStatus.OK);

      const base = `/client/v1/workspaces/${f.workspaceId}/page-shares/${f.record}/shared-record`;
      const offered = async (fieldId: string, search = '') =>
        (
          await app.inject({
            url: `${base}/choices?rootId=${f.space}&databaseId=${f.table}&fieldId=${fieldId}&search=${search}`,
            headers: f.outside.headers,
          })
        )
          .json<{ choices: { id: string; name: string }[] }>()
          .choices.map(({ id }) => id);
      const save = async (fields: object) =>
        (
          await app.inject({
            method: 'PATCH',
            url: base,
            headers: f.outside.headers,
            payload: {
              rootId: f.space,
              databaseId: f.table,
              expectedRevision: (await fetchNode(f.record))!.revision,
              fields,
            },
          })
        ).statusCode;
      const stored = async () =>
        ((await fetchNode(f.record))!.attributes as { fields: object }).fields;

      expect(await offered('who')).toEqual([f.outside.id]);
      expect(await offered('who', 'Reader')).toEqual([]);
      expect(await offered('near')).toEqual([f.record]);
      expect(await offered('far')).toEqual([]);

      // Nobody can be named from outside, not even by who knows the ID.
      expect(await save({ who: list(f.manager.id) })).toBe(400);
      expect(await save({ near: list(f.rowPage) })).toBe(400);
      // What is not shown stays, also when all that is shown is taken out.
      expect(
        await save({ who: list(f.outside.id), near: list(f.record) })
      ).toBe(200);
      expect(await stored()).toMatchObject({
        who: list(f.reader.id, f.other.id, f.outside.id),
        near: list(besideRow, f.record),
        far: list(besideRow),
      });
      expect(await save({ who: null, near: null, far: null })).toBe(200);
      expect(await stored()).toMatchObject({
        who: list(f.reader.id, f.other.id),
        near: list(besideRow),
        far: list(besideRow),
      });

      await f.share(f.given, f.outside.id, { role: 'viewer' });
      expect(await offered('who')).toEqual([]);
      expect(await save({ who: list(f.outside.id) })).toBe(403);
      await f.share(f.given, f.outside.id, { includeEverything: false });
      expect(await offered('near')).toEqual([]);
    } finally {
      config.partialPageSync = original;
    }
  });

  it('ends for a person and a group when several are restored at once', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      const { groupId } = (
        await f.manage({ action: 'create', name: 'Team', description: '' })
      ).json<{ groupId: string }>();
      await f.manage({
        action: 'member.add',
        groupId,
        targetUserId: f.outside.id,
      });
      const everything = {
        includeEverything: true,
        confirmPartialSync: 'viewer' as const,
      };
      const toGroup = { action: 'grant.set', groupId, targetId: f.beside };
      /** One page for the person, and one for the group. */
      const reachBelow = async () => {
        await f.share(f.given, f.outside.id);
        await f.manage({ ...toGroup, role: 'viewer' } as GroupAction);
        for (const response of [
          await f.share(f.given, f.outside.id, everything),
          await f.manage({ ...toGroup, ...everything } as GroupAction),
        ])
          expect(response.statusCode, response.body).toBe(200);
      };
      const base = `/client/v1/workspaces/${f.workspaceId}`;
      const get = (path: string) =>
        app.inject({ url: `${base}/${path}`, headers: f.outside.headers });
      const anchors = async () =>
        (await get('partial-sync/v1/roots'))
          .json<{ roots: { anchors: string[] }[] }>()
          .roots.flatMap((root) => root.anchors)
          .sort();
      const codes = async () => ({
        given: (await get(`page-shares/${f.given}`)).statusCode,
        beside: (await get(`page-shares/${f.beside}`)).statusCode,
        below: (await get(`page-shares/${f.rowPage}`)).statusCode,
      });
      const restore = async (nodeIds: string[]) => {
        const response = await app.inject({
          method: 'POST',
          url: `${base}/deleted-nodes/restore`,
          headers: f.manager.headers,
          payload: { nodeIds },
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toMatchObject({
          results: nodeIds.map((nodeId) => ({ nodeId, status: 'restored' })),
        });
      };
      const pages = [f.given, f.beside];

      // The pages by themselves, and then the Space with both of them in it.
      for (const nodeIds of [pages, [f.space]]) {
        await reachBelow();
        expect(await anchors()).toEqual([...pages].sort());
        expect(await codes()).toEqual({ given: 200, beside: 200, below: 200 });
        for (const nodeId of nodeIds)
          expect(await f.remove(f.manager, nodeId)).toBe(MutationStatus.OK);
        // Ended at once, before the job has collected what was inside.
        expect(await anchors()).toEqual([]);
        expect((await codes()).below).toBe(404);
        for (const nodeId of nodeIds)
          await nodeCleanHandler({
            type: 'node.clean',
            nodeId,
            workspaceId: f.workspaceId,
            userId: f.manager.id,
          });
        expect(await codes()).toEqual({ given: 404, beside: 404, below: 404 });
        await restore(nodeIds);
        // The pages are shared as they were, and nothing below them is.
        expect(await anchors()).toEqual([]);
        expect(await codes()).toEqual({ given: 200, beside: 200, below: 404 });
      }
    } finally {
      config.partialPageSync = original;
    }
  });

  it('edits descendants with a confirmed editor grant and rejects stale or revoked saves', async () => {
    const original = config.partialPageSync;
    config.partialPageSync = true;
    try {
      const f = await setup();
      const folderPage = generateId(IdType.Page);
      expect(
        await createNode({
          workspaceId: f.workspaceId,
          userId: f.manager.id,
          nodeId: folderPage,
          rootId: f.space,
          attributes: {
            type: 'page',
            name: 'Folder child',
            parentId: f.folder,
          },
        })
      ).toBe(true);
      const base = `/client/v1/workspaces/${f.workspaceId}/page-shares`;
      const body = (pageId: string, rootId = f.space, databaseId?: string) =>
        app.inject({
          method: 'PUT',
          url: `${base}/${pageId}`,
          headers: f.outside.headers,
          payload: {
            rootId,
            revision: null,
            databaseId,
            content: {
              type: 'rich_text',
              blocks: {
                note: {
                  id: 'note',
                  parentId: pageId,
                  type: 'paragraph',
                  index: 'a0',
                  content: [{ type: 'text', text: 'Changed' }],
                },
              },
            },
          },
        });
      const row = (expectedRevision: string) =>
        app.inject({
          method: 'PATCH',
          url: `${base}/${f.record}/shared-record`,
          headers: f.outside.headers,
          payload: {
            rootId: f.space,
            databaseId: f.table,
            expectedRevision,
            name: 'New row title',
            fields: { summary: { type: 'text', value: 'Updated row value' } },
          },
        });
      expect((await f.share(f.given, f.outside.id)).statusCode).toBe(200);
      expect(
        (
          await f.share(f.given, f.outside.id, {
            includeEverything: true,
            confirmPartialSync: 'viewer',
          })
        ).statusCode
      ).toBe(200);
      const revision = (await fetchNode(f.record))!.revision;
      expect((await body(folderPage)).statusCode).toBe(403);
      expect((await body(f.record, f.space, f.table)).statusCode).toBe(403);
      expect((await row(revision)).statusCode).toBe(403);

      expect(
        (await f.share(f.given, f.outside.id, { role: 'editor' })).statusCode
      ).toBe(200);
      expect(
        await f.change(f.manager, f.table, {
          fields: {
            summary: {
              type: 'text',
              id: 'summary',
              name: 'Summary',
              index: 'a0',
            },
          },
        })
      ).toBe(MutationStatus.OK);
      expect((await body(folderPage)).statusCode).toBe(200);
      expect((await body(f.rowPage)).statusCode).toBe(200);
      expect((await body(f.record, f.space, f.besideTable)).statusCode).toBe(
        403
      );
      expect((await body(f.record, f.space, f.table)).statusCode).toBe(200);
      expect((await body(f.record, f.space, f.table)).statusCode).toBe(409);
      expect((await body(f.beside)).statusCode).toBe(403);
      expect((await body(folderPage, f.besideTable)).statusCode).toBe(403);
      expect((await row(revision)).statusCode).toBe(200);
      const conflict = await row(revision);
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json().current).toMatchObject({
        revision: (await fetchNode(f.record))!.revision,
        name: 'New row title',
        fields: { summary: { type: 'text', value: 'Updated row value' } },
      });
      // The usual ways to change something stay closed.
      const denied = MutationStatus.FORBIDDEN;
      expect(await f.change(f.outside, f.record, { name: 'Taken' })).toBe(
        denied
      );
      expect(await f.change(f.outside, f.table, { name: 'Taken' })).toBe(
        denied
      );
      expect(await f.write(f.outside, folderPage)).toBe(denied);
      expect(await f.makePage(f.outside, f.folder)).toBe(denied);
      expect(await f.makeRow(f.outside, f.table)).toBe(denied);
      expect(await f.remove(f.outside, f.record)).toBe(denied);

      // A lock on a page is for that page, and keeps what was written before.
      await f.change(f.manager, f.given, { locked: true });
      const locked = async (pageId: string) => {
        const saved = await app.inject({
          method: 'PUT',
          url: `${base}/${pageId}`,
          headers: f.outside.headers,
          payload: {
            rootId: f.space,
            revision: (
              await app.inject({
                url: `${base}/${pageId}`,
                headers: f.outside.headers,
              })
            ).json<{ revision: string | null }>().revision,
            content: {
              type: 'rich_text',
              blocks: {
                note: {
                  id: 'note',
                  parentId: pageId,
                  type: 'paragraph',
                  index: 'a0',
                  content: [{ type: 'text', text: 'Changed again' }],
                },
              },
            },
          },
        });
        expect(saved.statusCode, saved.body).toBe(200);
        return !!saved.json<{ locked?: boolean }>().locked;
      };
      expect(await locked(folderPage)).toBe(false);
      expect(await locked(f.given)).toBe(true);
      await f.change(f.manager, f.table, { locked: true });
      expect(
        (await row((await fetchNode(f.record))!.revision)).statusCode
      ).toBe(403);
      await f.change(f.manager, f.table, { locked: false });
      expect(
        (await row((await fetchNode(f.record))!.revision)).statusCode
      ).toBe(200);
      expect((await fetchNode(f.record))?.attributes).toMatchObject({
        name: 'New row title',
        fields: { summary: { value: 'Updated row value' } },
      });

      expect(
        (await f.share(f.given, f.outside.id, { includeEverything: false }))
          .statusCode
      ).toBe(200);
      expect((await body(folderPage)).statusCode).toBe(403);
      expect(
        (await row((await fetchNode(f.record))!.revision)).statusCode
      ).toBe(403);
    } finally {
      config.partialPageSync = original;
    }
  });

  it.each(['person', 'group'] as const)(
    'closes what moves to another Space for a %s that has it open',
    async (kind) => {
      const original = config.partialPageSync;
      config.partialPageSync = true;
      try {
        const f = await setup();
        const elsewhere = generateId(IdType.Space);
        expect(
          await createNode({
            workspaceId: f.workspaceId,
            userId: f.manager.id,
            nodeId: elsewhere,
            rootId: elsewhere,
            attributes: {
              type: 'space',
              name: 'Elsewhere',
              visibility: 'private',
              collaborators: { [f.manager.id]: 'admin' },
            },
          })
        ).toBe(true);

        const everything = {
          includeEverything: true,
          confirmPartialSync: 'viewer' as const,
        };
        let groupId = '';
        if (kind === 'group')
          groupId = (
            await f.manage({ action: 'create', name: 'Team', description: '' })
          ).json<{ groupId: string }>().groupId;
        const grant = (value: object) =>
          kind === 'person'
            ? f.share(f.given, f.outside.id, value)
            : f.manage({
                action: 'grant.set',
                groupId,
                targetId: f.given,
                ...value,
              } as GroupAction);
        if (kind === 'group')
          await f.manage({
            action: 'member.add',
            groupId,
            targetUserId: f.outside.id,
          });
        const reachBelow = async () => {
          if (kind === 'person') await f.share(f.given, f.outside.id);
          for (const value of [
            { role: 'viewer' },
            everything,
            { role: 'editor' },
          ]) {
            const response = await grant(value);
            expect(response.statusCode, response.body).toBe(200);
          }
        };
        const consents = async () =>
          kind === 'person'
            ? (
                await database
                  .selectFrom('page_shares')
                  .select('partial_sync_root_id as root_id')
                  .where('page_id', '=', f.given)
                  .where('partial_sync_root_id', 'is not', null)
                  .execute()
              ).map(({ root_id }) => root_id)
            : (
                await database
                  .selectFrom('group_partial_sync_consents')
                  .select('root_id')
                  .where('page_id', '=', f.given)
                  .execute()
              ).map(({ root_id }) => root_id);

        const base = `/client/v1/workspaces/${f.workspaceId}`;
        const ask = async (
          method: 'GET' | 'POST' | 'PUT' | 'PATCH',
          path: string,
          payload?: object
        ) =>
          app.inject({
            method,
            url: `${base}/${path}`,
            headers: f.outside.headers,
            ...(payload && { payload }),
          });
        const code = async (...input: Parameters<typeof ask>) =>
          (await ask(...input)).statusCode;
        /** What an open screen goes on to ask, with the Space it knows. */
        const reads = async (rootId = f.space) => ({
          page: await code('GET', `page-shares/${f.rowPage}`),
          database: await code(
            'GET',
            `page-shares/${f.given}/databases/${f.table}`
          ),
          row: await code(
            'GET',
            `page-shares/${f.record}/shared-record?rootId=${rootId}&databaseId=${f.table}`
          ),
        });
        const saves = async (rootId = f.space) => {
          const document = await database
            .selectFrom('documents')
            .select('revision')
            .where('id', '=', f.rowPage)
            .executeTakeFirst();
          return {
            page: await code('PUT', `page-shares/${f.rowPage}`, {
              rootId,
              revision: document?.revision ?? null,
              content: {
                type: 'rich_text',
                blocks: {
                  note: {
                    id: 'note',
                    parentId: f.rowPage,
                    type: 'paragraph',
                    index: 'a0',
                    content: [{ type: 'text', text: generateId(IdType.Page) }],
                  },
                },
              },
            }),
            row: await code('PATCH', `page-shares/${f.record}/shared-record`, {
              rootId,
              databaseId: f.table,
              expectedRevision: (await fetchNode(f.record))!.revision,
              name: generateId(IdType.Page),
              fields: {},
            }),
          };
        };
        const sync = async (rootId = f.space) =>
          (
            await ask('POST', 'partial-sync/v1', { rootId, stream: 'nodes' })
          ).json<{ status: string; items?: { id: string }[] }>();
        const roots = async () =>
          (await ask('GET', 'partial-sync/v1/roots')).json<{
            roots: { rootId: string; anchors: string[] }[];
          }>().roots;
        const move = async (
          nodeId: string,
          originalParentId: string,
          parentId: string
        ) => {
          const send = (phase: string, payload: object) =>
            app.inject({
              method: 'POST',
              url: `${base}/space-moves/${phase}`,
              headers: f.manager.headers,
              payload,
            });
          const candidate = { nodeId, originalParentId, parentId };
          const preview = await send('preview', candidate);
          expect(preview.statusCode, preview.body).toBe(200);
          const moved = await send('apply', {
            candidate,
            shares: 'keep',
            approval: preview.json<{ approval: string }>().approval,
          });
          expect(moved.statusCode, moved.body).toBe(200);
        };
        const open = { page: 200, database: 200, row: 200 };
        const closed = { page: 404, database: 404, row: 404 };
        const saved = { page: 200, row: 200 };
        const denied = { page: 403, row: 403 };
        const expectClosed = async () => {
          const before = (await fetchNode(f.record))!.revision;
          for (const rootId of [f.space, elsewhere]) {
            expect(await reads(rootId)).toEqual(closed);
            expect(await saves(rootId)).toEqual(denied);
          }
          expect((await fetchNode(f.record))!.revision).toBe(before);
        };

        await reachBelow();
        expect(await reads()).toEqual(open);
        expect(await saves()).toEqual(saved);

        // A part of it moves out. The rest stays as it was.
        await move(f.folder, f.given, elsewhere);
        await expectClosed();
        expect(await consents()).toEqual([f.space]);
        expect(await roots()).toMatchObject([
          { rootId: f.space, anchors: [f.given] },
        ]);
        expect((await sync()).items?.map(({ id }) => id)).toEqual([f.given]);
        expect(await sync(elsewhere)).toEqual({ status: 'unavailable' });
        await move(f.folder, elsewhere, f.given);
        expect(await reads()).toEqual(open);
        expect(await saves()).toEqual(saved);

        // All of it moves, with its shares. The reach below ends there.
        const expectEnded = async () => {
          await expectClosed();
          expect(await roots()).toEqual([]);
          for (const rootId of [f.space, elsewhere])
            expect(await sync(rootId)).toEqual({ status: 'unavailable' });
        };
        await move(f.given, f.space, elsewhere);
        expect(await consents()).toEqual([]);
        await expectEnded();
        expect(await code('GET', `page-shares/${f.given}`)).toBe(200);

        // A confirmation for the Space it has left opens nothing by itself.
        if (kind === 'person')
          await database
            .updateTable('page_shares')
            .set({ partial_sync_root_id: f.space })
            .where('page_id', '=', f.given)
            .execute();
        else
          await database
            .insertInto('group_partial_sync_consents')
            .values({ group_id: groupId, page_id: f.given, root_id: f.space })
            .execute();
        await expectEnded();

        // Nor does it come back with the page.
        await move(f.given, elsewhere, f.space);
        expect(await consents()).toEqual([]);
        await expectEnded();
        await reachBelow();
        expect(await reads()).toEqual(open);
        expect(await saves()).toEqual(saved);
      } finally {
        config.partialPageSync = original;
      }
    }
  );

  it('keeps the reach of every share that did not ask for more', async () => {
    const f = await setup();
    await database
      .insertInto('page_shares')
      .values({
        page_id: f.given,
        viewer_id: f.reader.id,
        role: 'editor',
        include_folder_descendants: true,
      })
      .execute();
    // An app from before this one says nothing about it.
    await f.share(f.given, f.other.id);
    await f.share(f.given, f.other.id, { role: 'editor' });
    for (const who of [f.reader, f.other]) {
      const results = await f.editsBelow(who);
      expect(results).toEqual(every(results, MutationStatus.FORBIDDEN));
      expect(await f.pageRoles(who)).toBeUndefined();
    }
  });

  it('gives nothing below to people who cannot see the space', async () => {
    const f = await setup();
    // For somebody new it applies as far as it can.
    await f.share(f.given, f.outside.id, { includeEverything: true });
    await f.share(f.given, f.outside.id, { role: 'editor' });
    expect(await f.viewers()).toMatchObject([
      { id: f.outside.id, includeEverything: false, seesSpace: false },
    ]);
    const refused = await f.share(f.given, f.outside.id, {
      includeEverything: true,
    });
    expect(refused.statusCode).toBe(409);
    // Not even when the row says so, as after somebody left the space.
    await database
      .updateTable('page_shares')
      .set({ include_everything: true })
      .where('viewer_id', '=', f.outside.id)
      .execute();
    const results = await f.editsBelow(f.outside);
    expect(results).toEqual(every(results, MutationStatus.FORBIDDEN));
    expect(await f.pageRoles(f.outside)).toBeUndefined();
  });

  it('ends when the person leaves the space', async () => {
    const f = await setup();
    await f.share(f.given, f.reader.id, { includeEverything: true });
    await f.share(f.given, f.reader.id, { role: 'editor' });
    expect(
      await f.change(f.manager, f.space, {
        collaborators: { [f.manager.id]: 'admin', [f.other.id]: 'viewer' },
      })
    ).toBe(MutationStatus.OK);
    const results = await f.editsBelow(f.reader);
    expect(results).toEqual(every(results, MutationStatus.FORBIDDEN));
  });

  it('does not let a row be put into a database outside the page', async () => {
    const f = await setup();
    await f.share(f.given, f.reader.id, { includeEverything: true });
    await f.share(f.given, f.reader.id, { role: 'editor' });
    expect(await f.makeRow(f.reader, f.table, f.besideTable)).toBe(
      MutationStatus.FORBIDDEN
    );
    expect(
      await f.change(f.reader, f.record, { databaseId: f.besideTable })
    ).toBe(MutationStatus.FORBIDDEN);
    expect(await f.makeRow(f.manager, f.table, f.besideTable)).toBe(
      MutationStatus.CREATED
    );
    // Nor to change one that is already listed there.
    const listed = await database
      .selectFrom('nodes')
      .select('id')
      .where('parent_id', '=', f.table)
      .where('id', '!=', f.record)
      .executeTakeFirstOrThrow();
    expect(await f.change(f.reader, listed.id, { name: 'Changed' })).toBe(
      MutationStatus.FORBIDDEN
    );
    expect(await f.change(f.manager, listed.id, { name: 'Changed' })).toBe(
      MutationStatus.OK
    );
  });

  it('works for a group only while all of it sees the space', async () => {
    const f = await setup();
    const created = await f.manage({
      action: 'create',
      name: 'Group',
      description: '',
    });
    const { groupId } = created.json<{ groupId: string }>();
    const grant = { action: 'grant.set', groupId, targetId: f.given } as const;
    const join = (targetUserId: string) =>
      f.manage({ action: 'member.add', groupId, targetUserId });
    await join(f.reader.id);
    expect(
      (await f.manage({ ...grant, role: 'editor', includeEverything: true }))
        .statusCode
    ).toBe(200);
    const below = await f.editsBelow(f.reader);
    expect(below).toEqual(allDone(below));

    // Somebody who joins later without seeing the space gets the old reach.
    await join(f.outside.id);
    const later = await f.editsBelow(f.outside);
    expect(later).toEqual(every(later, MutationStatus.FORBIDDEN));
    await f.manage({ ...grant, includeEverything: false });
    expect(
      (await f.manage({ ...grant, includeEverything: true })).statusCode
    ).toBe(409);
  });

  it('is not given to what works in the name of a person', async () => {
    const f = await setup();
    await f.share(f.given, f.reader.id, { includeEverything: true });
    await f.share(f.given, f.reader.id, { role: 'editor' });
    expect(await getUserGrantRoles(f.workspaceId, f.reader.id)).toEqual({
      [f.given]: 'editor',
    });
    // What Agent keys and imports ask.
    expect(await getUserSpaceGroupRoles(f.workspaceId, f.reader.id)).toEqual(
      {}
    );
  });
});
