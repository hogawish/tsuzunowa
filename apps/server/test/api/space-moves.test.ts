import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  FileStatus,
  generateId,
  IdType,
  MutationStatus,
  richTextContentSchema,
  type NodeAttributes,
  type SpaceMoveInput,
  type SpaceMovePreview,
  type SpaceMoveShares,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  createDocument,
  updateDocument,
  updateDocumentFromMutation,
} from '@colanode/server/lib/documents';
import {
  createNode,
  createNodeFromMutation,
  deleteNodeFromMutation,
  fetchNodeTree,
  updateNode,
} from '@colanode/server/lib/nodes';
import { refreshBodySearchBatch } from '@colanode/server/jobs/body-search-refresh';
import * as nodeWrites from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';
import { DocumentUpdateSynchronizer } from '@colanode/server/synchronizers/document-updates';
import { NodeTombstoneSynchronizer } from '@colanode/server/synchronizers/node-tombstones';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  buildCreateNodeMutation,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
beforeAll(async () => {
  vi.spyOn(jobService, 'addJob').mockResolvedValue(undefined);
  await app.ready();
});
afterAll(() => app.close());

type Ready = Extract<SpaceMovePreview, { status: 'ready' }>;

const paragraph = (id: string, parentId: string, text: string) => ({
  id,
  type: 'paragraph' as const,
  parentId,
  index: 'a0',
  content: [{ type: 'text' as const, text }],
});

/** Someone manages both Spaces; two others read one of them each. */
const setup = async () => {
  const owner = await createAccount({ name: 'Both' });
  const workspace = await createWorkspace({ createdBy: owner.id });
  const base = `/client/v1/workspaces/${workspace.id}`;
  const person = async (name: string, role: 'owner' | 'collaborator') => {
    const account = name === 'Both' ? owner : await createAccount({ name });
    const user = await createUser({ account, workspaceId: workspace.id, role });
    const { token, device } = await createDevice({ accountId: account.id });
    const context = {
      id: workspace.id,
      status: 1,
      user: { id: user.id, role, accountId: account.id, groupRoles: {} },
    } as unknown as WorkspaceContext;
    const reader = {
      userId: user.id,
      workspaceId: workspace.id,
      accountId: account.id,
      deviceId: device.id,
    };
    return { id: user.id, name, token, context, reader };
  };
  const both = await person('Both', 'owner');
  const oldOnly = await person('Old only', 'collaborator');
  const newOnly = await person('New only', 'collaborator');
  const outsider = await person('Outsider', 'collaborator');

  const scope = { workspaceId: workspace.id, userId: both.id };
  const add = async (
    type: IdType,
    rootId: string | null,
    attributes: NodeAttributes
  ) => {
    const nodeId = generateId(type);
    expect(
      await createNode({
        ...scope,
        nodeId,
        rootId: rootId ?? nodeId,
        attributes,
      })
    ).toBe(true);
    return nodeId;
  };
  const space = (name: string, collaborators: Record<string, string>) =>
    add(IdType.Space, null, {
      type: 'space',
      name,
      visibility: 'private',
      collaborators,
    } as NodeAttributes);
  const page = (rootId: string, parentId: string, name: string) =>
    add(IdType.Page, rootId, { type: 'page', name, parentId });

  const from = await space('Old', {
    [both.id]: 'admin',
    [oldOnly.id]: 'editor',
  });
  const to = await space('New', {
    [both.id]: 'admin',
    [newOnly.id]: 'editor',
  });
  const top = await page(from, from, 'Handbook');
  const child = await page(from, top, 'Chapter');
  await createDocument({
    ...scope,
    nodeId: child,
    content: {
      type: 'rich_text',
      blocks: { one: paragraph('one', child, 'First') },
    },
  });

  const send = (
    phase: 'preview' | 'apply',
    payload: object,
    token = both.token
  ) =>
    app.inject({
      method: 'POST',
      url: `${base}/space-moves/${phase}`,
      headers: buildAuthHeader(token),
      payload,
    });
  const candidate = (
    nodeId = top,
    originalParentId = from,
    parentId = to
  ): SpaceMoveInput => ({ nodeId, originalParentId, parentId });
  const preview = async (input = candidate()) => {
    const response = await send('preview', input);
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as SpaceMovePreview;
  };
  const move = async (
    input = candidate(),
    shares: SpaceMoveShares = 'keep'
  ) => {
    const { approval } = (await preview(input)) as Ready;
    const response = await send('apply', {
      candidate: input,
      shares,
      approval,
    });
    expect(response.statusCode, response.body).toBe(200);
  };
  const roots = async (ids: string[]) =>
    new Set(
      (
        await database
          .selectFrom('nodes')
          .select('root_id')
          .where('id', 'in', ids)
          .execute()
      ).map((row) => row.root_id)
    );
  const tombstones = async (
    reader: typeof both.reader,
    rootId = from,
    legacy = false
  ) =>
    (
      await new NodeTombstoneSynchronizer(
        'tombstones',
        reader,
        { type: 'node.tombstones', rootId, ...(legacy ? {} : { moves: true }) },
        '0'
      ).fetchData()
    )?.items.map((item) => item.data) ?? [];

  return {
    ...scope,
    base,
    both,
    oldOnly,
    newOnly,
    outsider,
    from,
    to,
    top,
    child,
    add,
    page,
    send,
    candidate,
    preview,
    move,
    roots,
    tombstones,
  };
};

type Setup = Awaited<ReturnType<typeof setup>>;

const documentText = async (id: string) => {
  const { content } = await database
    .selectFrom('documents')
    .select('content')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return JSON.stringify(content);
};

/** An edit made on a device that has only the body it was sent before. */
const editBody = async (id: string, text: string) => {
  const updates = await database
    .selectFrom('document_updates')
    .select('data')
    .where('document_id', '=', id)
    .execute();
  const ydoc = new YDoc();
  for (const { data } of updates) ydoc.applyUpdate(data);
  const content = richTextContentSchema.parse(ydoc.getObject());
  const update = ydoc.update(richTextContentSchema, {
    ...content,
    blocks: {
      ...content.blocks,
      [text]: paragraph(text, id, text),
    },
  })!;
  return {
    documentId: id,
    updateId: generateId(IdType.Update),
    data: encodeState(update),
    createdAt: new Date().toISOString(),
  };
};

describe('moving to another Space', () => {
  it('wakes each reader of an interaction moved to the new Space only once', async () => {
    const s = await setup();
    await database
      .insertInto('node_interactions')
      .values(
        [
          [s.top, s.both.id],
          [s.child, s.both.id],
          [s.child, s.oldOnly.id],
        ].map(([node, reader]) => ({
          node_id: node!,
          collaborator_id: reader!,
          root_id: s.from,
          workspace_id: s.workspaceId,
          last_seen_at: new Date(),
        }))
      )
      .execute();
    const publish = vi.spyOn(eventBus, 'publish');
    try {
      await s.move();
      expect(
        publish.mock.calls
          .flatMap(([event]) =>
            event.type === 'node.interaction.updated' && event.rootId === s.to
              ? [event.collaboratorId]
              : []
          )
          .sort()
      ).toEqual([s.both.id, s.oldOnly.id].sort());
    } finally {
      publish.mockRestore();
    }
  });
  it('takes along pages, databases, files, bodies and history under the same ids', async () => {
    const s = await setup();
    const databaseId = await s.add(IdType.Database, s.from, {
      type: 'database',
      name: 'Tasks',
      parentId: s.top,
      fields: {
        note: { id: 'note', type: 'text', name: 'Note', index: 'a0' },
      },
    } as NodeAttributes);
    const viewId = await s.add(IdType.DatabaseView, s.from, {
      type: 'database_view',
      name: 'All',
      parentId: databaseId,
      layout: 'table',
      index: 'a0',
    } as NodeAttributes);
    const recordId = await s.add(IdType.Record, s.from, {
      type: 'record',
      name: 'Row',
      parentId: databaseId,
      databaseId,
      fields: {},
    } as NodeAttributes);
    const fileId = await s.add(IdType.File, s.from, {
      type: 'file',
      subtype: 'other',
      parentId: s.child,
      name: 'Plan',
      originalName: 'plan.txt',
      mimeType: 'text/plain',
      extension: '.txt',
      size: 4,
      version: '1',
      status: FileStatus.Ready,
    } as NodeAttributes);
    await database
      .insertInto('uploads')
      .values({
        file_id: fileId,
        upload_id: generateId(IdType.Upload),
        workspace_id: s.workspaceId,
        root_id: s.from,
        mime_type: 'text/plain',
        size: 4,
        path: `files/${fileId}`,
        version_id: '1',
        created_at: new Date(),
        created_by: s.userId,
      })
      .execute();
    await updateDocument({
      documentId: s.child,
      workspaceId: s.workspaceId,
      userId: s.userId,
      updater: (content) => ({
        ...content,
        blocks: {
          ...content.blocks,
          two: paragraph('two', s.child, 'Second'),
        },
      }),
    });
    const ids = [s.top, s.child, databaseId, viewId, recordId, fileId];
    const history = () =>
      database
        .selectFrom('document_updates')
        .select(['id', 'created_at', 'created_by'])
        .where('document_id', '=', s.child)
        .orderBy('revision')
        .execute();
    for (const name of ['Second name', 'Third name', 'Fourth name'])
      await updateNode({
        nodeId: s.child,
        workspaceId: s.workspaceId,
        userId: s.userId,
        updater: (page) => ({ ...page, name }) as NodeAttributes,
      });
    const nodeHistory = async () =>
      (
        await database
          .selectFrom('node_updates')
          .select('id')
          .where('node_id', 'in', ids)
          .orderBy('revision')
          .execute()
      ).map((row) => row.id);
    const nodesBefore = await nodeHistory();
    const before = await history();
    const bodyBefore = await documentText(s.child);
    expect(before).toHaveLength(2);

    expect(await s.preview()).toMatchObject({
      status: 'ready',
      itemCount: ids.length,
      fromSpace: 'Old',
      toSpace: 'New',
    });
    await s.move();

    expect(await s.roots(ids)).toEqual(new Set([s.to]));
    for (const table of [
      'node_updates',
      'document_updates',
      'uploads',
    ] as const) {
      const left = await database
        .selectFrom(table)
        .select('root_id')
        .where('workspace_id', '=', s.workspaceId)
        .where('root_id', '=', s.from)
        .execute();
      // Only the Space's own update stays where it was.
      expect(left, table).toHaveLength(table === 'node_updates' ? 1 : 0);
    }
    expect(await history()).toEqual(before);
    // The move itself is the last thing that happened to them.
    expect((await nodeHistory()).slice(0, -1)).toEqual(nodesBefore);
    expect(await documentText(s.child)).toBe(bodyBefore);
    expect((await fetchNodeTree(recordId)).map((node) => node.id)).toEqual([
      s.to,
      s.top,
      databaseId,
      recordId,
    ]);
  });

  it('tells each reader what the move means to them', async () => {
    const s = await setup();
    const latest = (
      await database
        .selectFrom('node_updates')
        .select('revision')
        .where('root_id', '=', s.to)
        .orderBy('revision', 'desc')
        .executeTakeFirstOrThrow()
    ).revision;
    const revisions = new Map(
      (
        await database
          .selectFrom('nodes')
          .select(['id', 'revision'])
          .where('id', 'in', [s.top, s.child])
          .execute()
      ).map((row) => [row.id, row.revision])
    );
    await s.move();

    const own = await s.tombstones(s.both.reader);
    expect(own.map((item) => item.id).sort()).toEqual([s.top, s.child].sort());
    for (const item of own) {
      expect(item.movedToRootId).toBe(s.to);
      expect(item.nodeRevision).toBe(revisions.get(item.id));
    }

    // Nothing that says where it went, or that it is still there.
    const lost = await s.tombstones(s.oldOnly.reader);
    expect(lost.map((item) => item.id).sort()).toEqual([s.top, s.child].sort());
    expect(JSON.stringify(lost)).not.toContain(s.to);
    expect(JSON.stringify(lost)).not.toContain('Handbook');
    expect(lost.every((item) => item.movedToRootId === undefined)).toBe(true);

    // An earlier client that keeps reading the pages must not delete them.
    const legacy = await s.tombstones(s.both.reader, s.from, true);
    expect(legacy.map((item) => item.id)).toEqual(['', '']);

    // Someone who had read the next Space to its end receives everything.
    const arrived = await new NodeUpdatesSynchronizer(
      'nodes',
      s.newOnly.reader,
      { type: 'node.updates', rootId: s.to },
      latest
    ).fetchData();
    const items = arrived!.items.map((item) => item.data);
    expect(new Set(items.map((item) => item.nodeId))).toEqual(
      new Set([s.top, s.child])
    );
    expect(items.every((item) => item.rootId === s.to)).toBe(true);
    const body = await new DocumentUpdateSynchronizer(
      'body',
      s.newOnly.reader,
      {
        type: 'document.scoped.updates.text',
        rootId: s.to,
        documentId: s.child,
      },
      '0'
    ).fetchData();
    expect(body?.items).toHaveLength(1);
  });

  it('is only for those who manage both Spaces', async () => {
    const s = await setup();
    const { approval } = (await s.preview()) as Ready;
    const apply = { candidate: s.candidate(), shares: 'keep', approval };
    const setRole = (spaceId: string, role: 'admin' | 'editor') =>
      updateNode({
        nodeId: spaceId,
        workspaceId: s.workspaceId,
        userId: s.userId,
        updater: (space) => {
          if (space.type === 'space') space.collaborators[s.oldOnly.id] = role;
          return space;
        },
      });

    for (const [old, next, expected] of [
      ['admin', 'editor', 403],
      ['editor', 'admin', 403],
      ['admin', 'admin', 200],
    ] as const) {
      await setRole(s.from, old);
      await setRole(s.to, next);
      const token = s.oldOnly.token;
      expect((await s.send('preview', s.candidate(), token)).statusCode).toBe(
        expected
      );
      // Someone else's approval is worth nothing either way.
      expect((await s.send('apply', apply, token)).statusCode).toBe(
        expected === 200 ? 409 : 403
      );
    }
    expect(await s.roots([s.top, s.child])).toEqual(new Set([s.from]));
  });

  it('names who gains, loses and keeps access, with and without the shares', async () => {
    const s = await setup();
    await database
      .insertInto('page_shares')
      .values([
        {
          page_id: s.child,
          viewer_id: s.oldOnly.id,
          role: 'viewer',
        },
        {
          page_id: s.child,
          viewer_id: s.outsider.id,
          role: 'viewer',
        },
      ])
      .execute();
    const { audience, shares } = (await s.preview()) as Ready;
    expect(shares).toEqual({ people: 2, groups: 0, invitations: 0 });
    const names = (list: { name: string }[]) =>
      list.map((person) => person.name).sort();
    expect(names(audience.keep.gains)).toEqual(['New only']);
    expect(audience.keep.loses).toEqual([
      { id: s.oldOnly.id, name: 'Old only', keepsShared: true },
    ]);
    expect(names(audience.remove.loses)).toEqual(['Old only', 'Outsider']);
    expect(audience.remove.loses.every((person) => !person.keepsShared)).toBe(
      true
    );

    const opens = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `${s.base}/page-shares/${s.child}`,
          headers: buildAuthHeader(s.outsider.token),
        })
      ).statusCode;
    await s.move(s.candidate(), 'keep');
    expect(await opens()).toBe(200);
    await s.move(s.candidate(s.top, s.to, s.from), 'remove');
    expect(await opens()).toBe(404);
  });

  it('counts a share on the parent it leaves, which no longer reaches it', async () => {
    const s = await setup();
    await database
      .insertInto('page_shares')
      .values({
        page_id: s.top,
        viewer_id: s.outsider.id,
        role: 'editor',
      })
      .execute();
    const input = s.candidate(s.child, s.top, s.to);
    const { audience, shares } = (await s.preview(input)) as Ready;
    expect(shares.people).toBe(0);
    expect(audience.keep.loses.map((person) => person.name).sort()).toEqual([
      'Old only',
      'Outsider',
    ]);
  });

  it('asks again when the people have changed since the review', async () => {
    const s = await setup();
    const { approval } = (await s.preview()) as Ready;
    await updateNode({
      nodeId: s.to,
      workspaceId: s.workspaceId,
      userId: s.userId,
      updater: (space) => {
        if (space.type === 'space')
          space.collaborators[s.outsider.id] = 'viewer';
        return space;
      },
    });
    const response = await s.send('apply', {
      candidate: s.candidate(),
      shares: 'keep',
      approval,
    });
    expect(response.statusCode).toBe(409);
    expect(await s.roots([s.top, s.child])).toEqual(new Set([s.from]));
  });

  it('leaves everything as it was when it fails halfway', async () => {
    const s = await setup();
    const { approval } = (await s.preview()) as Ready;
    const state = async () => ({
      nodes: await database
        .selectFrom('nodes')
        .selectAll()
        .where('workspace_id', '=', s.workspaceId)
        .orderBy('id')
        .execute(),
      updates: await database
        .selectFrom('node_updates')
        .select(['id', 'root_id', 'revision'])
        .where('workspace_id', '=', s.workspaceId)
        .orderBy('id')
        .execute(),
      bodies: await database
        .selectFrom('document_updates')
        .select(['id', 'root_id', 'revision'])
        .where('workspace_id', '=', s.workspaceId)
        .orderBy('id')
        .execute(),
      paths: await database
        .selectFrom('node_paths')
        .select(['ancestor_id', 'descendant_id', 'level'])
        .where('workspace_id', '=', s.workspaceId)
        .orderBy('ancestor_id')
        .orderBy('descendant_id')
        .execute(),
      tombstones: await s.tombstones(s.both.reader),
    });
    const before = await state();
    const write = vi
      .spyOn(nodeWrites, 'persistNodeUpdate')
      .mockRejectedValueOnce(new Error('disk full'));
    const body = { candidate: s.candidate(), shares: 'remove', approval };
    try {
      expect((await s.send('apply', body)).statusCode).toBe(500);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      write.mockRestore();
    }
    expect(await state()).toEqual(before);
    expect((await s.send('apply', body)).statusCode).toBe(200);
  });

  it('changes what search, links and Agent keys reach', async () => {
    const s = await setup();
    const issue = async (spaceId: string) => {
      const response = await app.inject({
        method: 'POST',
        url: '/client/v1/accounts/agent-keys',
        headers: buildAuthHeader(s.both.token),
        payload: {
          workspaceId: s.workspaceId,
          name: 'Key',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          scopes: { [spaceId]: 'read' },
        },
      });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().token as string;
    };
    const keys = { from: await issue(s.from), to: await issue(s.to) };
    const found = async (token: string) => {
      const response = await app.inject({
        method: 'POST',
        url: `${s.base}/bodies/search`,
        headers: buildAuthHeader(token),
        payload: { q: 'First' },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.body.includes(s.child);
    };
    const opens = async (url: string, token: string) =>
      (await app.inject({ url, headers: buildAuthHeader(token) }))
        .statusCode === 200;
    const reached = async () => {
      const agent = `/agent/v1/workspaces/${s.workspaceId}/nodes/${s.child}/body`;
      const body = `${s.base}/bodies/${s.child}/snapshot`;
      return {
        search: [await found(s.oldOnly.token), await found(s.newOnly.token)],
        body: [
          await opens(body, s.oldOnly.token),
          await opens(body, s.newOnly.token),
        ],
        agent: [await opens(agent, keys.from), await opens(agent, keys.to)],
      };
    };
    // Other tests share the queue of bodies to index.
    await vi.waitFor(async () => {
      await refreshBodySearchBatch();
      expect(await found(s.oldOnly.token)).toBe(true);
    });
    const old = [true, false];
    expect(await reached()).toEqual({ search: old, body: old, agent: old });
    await s.move();
    const next = [false, true];
    expect(await reached()).toEqual({ search: next, body: next, agent: next });
  });

  it('can go back, without leaving it marked as gone', async () => {
    const s = await setup();
    await s.move();
    await s.move(s.candidate(s.top, s.to, s.from));
    expect(await s.tombstones(s.both.reader)).toEqual([]);
    expect(await s.tombstones(s.oldOnly.reader)).toEqual([]);
    expect(await s.tombstones(s.newOnly.reader, s.to)).toHaveLength(2);

    expect(
      await deleteNodeFromMutation(s.both.context, {
        nodeId: s.child,
        rootId: s.from,
        deletedAt: new Date().toISOString(),
      })
    ).toBe(MutationStatus.OK);
    expect(await s.tombstones(s.oldOnly.reader)).toHaveLength(1);
  });
});

describe('the record of access changes', () => {
  const recorded = async (s: Setup, after: string) =>
    (
      await database
        .selectFrom('access_history')
        .selectAll()
        .where('workspace_id', '=', s.workspaceId)
        .where('sequence', '>', after)
        .orderBy('sequence')
        .execute()
    ).map((row) => ({
      by: row.actor_account_id,
      what: `${row.kind} ${row.action} ${row.target_id}`,
      before: row.before,
      after: row.after,
    }));
  const latest = async () =>
    (
      await database
        .selectFrom('access_history')
        .select((eb) => eb.fn.max('sequence').as('sequence'))
        .executeTakeFirstOrThrow()
    ).sequence;

  /** One page shared with a person, a group and someone invited. */
  const share = async (s: Setup) => {
    const groupId = generateId(IdType.User);
    await database
      .insertInto('workspace_groups')
      .values({
        id: groupId,
        workspace_id: s.workspaceId,
        name: 'Group',
        description: '',
        updated_by: s.userId,
        created_by: s.userId,
      })
      .execute();
    await database
      .insertInto('workspace_group_grants')
      .values({
        workspace_id: s.workspaceId,
        group_id: groupId,
        target_id: s.child,
        role: 'viewer',
        created_by: s.userId,
      })
      .execute();
    await database
      .insertInto('page_shares')
      .values({ page_id: s.child, viewer_id: s.outsider.id, role: 'viewer' })
      .execute();
    await database
      .insertInto('page_invitations')
      .values({
        page_id: s.child,
        email: 'invited@example.com',
        token_hash: generateId(IdType.Update),
        role: 'viewer',
        inviter_id: s.userId,
        expires_at: new Date(Date.now() + 3_600_000),
      })
      .execute();
  };

  it('has the move once for each page, and the shares it ended', async () => {
    const s = await setup();
    await share(s);
    const by = s.both.reader.accountId;
    const moved = (id: string, was: object, is: object) => ({
      by,
      what: `location changed ${id}`,
      before: was,
      after: is,
    });

    let start = await latest();
    await s.move();
    const kept = await recorded(s, start);
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(
      expect.arrayContaining([
        moved(
          s.top,
          { parentId: s.from, spaceId: s.from },
          { parentId: s.to, spaceId: s.to }
        ),
        moved(
          s.child,
          { parentId: s.top, spaceId: s.from },
          { parentId: s.top, spaceId: s.to }
        ),
      ])
    );

    start = await latest();
    await s.move(s.candidate(s.top, s.to, s.from), 'remove');
    const removed = await recorded(s, start);
    expect(removed.every((row) => row.by === by)).toBe(true);
    expect(removed.map((row) => row.what).sort()).toEqual(
      [
        `group_access removed ${s.child}`,
        `location changed ${s.child}`,
        `location changed ${s.top}`,
        `page_invitation removed ${s.child}`,
        `page_share removed ${s.child}`,
      ].sort()
    );
  });

  it('has nothing of a move that failed, and one of a move tried again', async () => {
    const s = await setup();
    await share(s);
    const { approval } = (await s.preview()) as Ready;
    const body = { candidate: s.candidate(), shares: 'remove', approval };
    const start = await latest();
    const write = nodeWrites.persistNodeUpdate;
    const spy = vi.spyOn(nodeWrites, 'persistNodeUpdate');
    // Everything is written each time before it fails.
    const failWith = (error: Error) =>
      spy.mockImplementationOnce(async (...input) => {
        await write(...input);
        throw error;
      });
    try {
      failWith(new Error('disk full'));
      expect((await s.send('apply', body)).statusCode).toBe(500);
      expect(await recorded(s, start)).toEqual([]);

      failWith(Object.assign(new Error('deadlock'), { code: '40P01' }));
      expect((await s.send('apply', body)).statusCode).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(await recorded(s, start)).toHaveLength(5);
  });
});

describe('changes that arrive after a move', () => {
  it('takes the ones of a person who can edit in the next Space, and no others', async () => {
    const s = await setup();
    const kept = await editBody(s.child, 'kept');
    const refused = await editBody(s.child, 'refused');
    await s.move();

    expect(await updateDocumentFromMutation(s.both.context, kept)).toBe(
      MutationStatus.OK
    );
    expect(await updateDocumentFromMutation(s.oldOnly.context, refused)).toBe(
      MutationStatus.FORBIDDEN
    );
    const text = await documentText(s.child);
    expect(text).toContain('First');
    expect(text).toContain('kept');
    expect(text).not.toContain('refused');
    const { root_id: rootId } = await database
      .selectFrom('document_updates')
      .select('root_id')
      .where('id', '=', kept.updateId)
      .executeTakeFirstOrThrow();
    expect(rootId).toBe(s.to);
  });

  it('places a page made offline below the moved one in the next Space', async () => {
    const s = await setup();
    await s.move();
    const make = (nodeId: string) =>
      buildCreateNodeMutation({
        nodeId,
        attributes: { type: 'page', name: 'Offline', parentId: s.child },
      }).data;
    const nodeId = generateId(IdType.Page);
    expect(await createNodeFromMutation(s.both.context, make(nodeId))).toBe(
      MutationStatus.CREATED
    );
    expect(await s.roots([nodeId])).toEqual(new Set([s.to]));
    expect(
      await createNodeFromMutation(
        s.oldOnly.context,
        make(generateId(IdType.Page))
      )
    ).toBe(MutationStatus.FORBIDDEN);
  });

  it('refuses a deletion by a person who lost the page', async () => {
    const s = await setup();
    await s.move();
    expect(
      await deleteNodeFromMutation(s.oldOnly.context, {
        nodeId: s.child,
        rootId: s.from,
        deletedAt: new Date().toISOString(),
      })
    ).toBe(MutationStatus.FORBIDDEN);
    expect(await s.roots([s.child])).toEqual(new Set([s.to]));
  });
});

describe('a move at the same time as something else', () => {
  /** Runs `during` while the move has written everything but not committed. */
  const whileMoving = async (s: Setup, during: () => Promise<unknown>) => {
    const { approval } = (await s.preview()) as Ready;
    const write = nodeWrites.persistNodeUpdate;
    let other: Promise<unknown> | undefined;
    const spy = vi
      .spyOn(nodeWrites, 'persistNodeUpdate')
      .mockImplementationOnce(async (...input) => {
        const result = await write(...input);
        other = during();
        // Long enough for it to read the old place and wait for the lock.
        await new Promise((resolve) => setTimeout(resolve, 300));
        return result;
      });
    try {
      const response = await s.send('apply', {
        candidate: s.candidate(),
        shares: 'keep',
        approval,
      });
      expect(response.statusCode, response.body).toBe(200);
    } finally {
      spy.mockRestore();
    }
    return other!;
  };

  it('does not let an edit slip into a Space its author cannot edit', async () => {
    const s = await setup();
    const edit = await editBody(s.child, 'late');
    expect(
      await whileMoving(s, () =>
        updateDocumentFromMutation(s.oldOnly.context, edit)
      )
    ).toBe(MutationStatus.FORBIDDEN);
    expect(await documentText(s.child)).not.toContain('late');
  });

  it('keeps an edit by someone who can, after everything the move brought', async () => {
    const s = await setup();
    const edit = await editBody(s.child, 'late');
    expect(
      await whileMoving(s, () =>
        updateDocumentFromMutation(s.both.context, edit)
      )
    ).toBe(MutationStatus.OK);
    const rows = await database
      .selectFrom('document_updates')
      .select(['id', 'root_id'])
      .where('document_id', '=', s.child)
      .orderBy('revision')
      .execute();
    expect(rows.at(-1)).toEqual({ id: edit.updateId, root_id: s.to });
    expect(rows.every((row) => row.root_id === s.to)).toBe(true);
  });

  it('never leaves a new page in the Space its parent has left', async () => {
    const s = await setup();
    const nodeId = generateId(IdType.Page);
    const { data } = buildCreateNodeMutation({
      nodeId,
      attributes: { type: 'page', name: 'Late', parentId: s.child },
    });
    const create = () => createNodeFromMutation(s.both.context, data);
    // The device sends it again when the server could not take it.
    if ((await whileMoving(s, create)) !== MutationStatus.CREATED)
      expect(await create()).toBe(MutationStatus.CREATED);
    expect(await s.roots([nodeId])).toEqual(new Set([s.to]));
    expect((await fetchNodeTree(nodeId)).map((node) => node.id)).toEqual([
      s.to,
      s.top,
      s.child,
      nodeId,
    ]);
  });

  it('refuses a deletion that waited for it by someone who lost the page', async () => {
    const s = await setup();
    expect(
      await whileMoving(s, () =>
        deleteNodeFromMutation(s.oldOnly.context, {
          nodeId: s.child,
          rootId: s.from,
          deletedAt: new Date().toISOString(),
        })
      )
    ).toBe(MutationStatus.FORBIDDEN);
    expect(await s.roots([s.child])).toEqual(new Set([s.to]));
  });

  it('does one of two moves of the same page, and both of two in opposite directions', async () => {
    const s = await setup();
    const back = await s.page(s.to, s.to, 'Other');
    const there = s.candidate();
    const here = s.candidate(back, s.to, s.from);
    const [first, second] = [
      (await s.preview(there)) as Ready,
      (await s.preview(here)) as Ready,
    ];
    const apply = (candidate: SpaceMoveInput, { approval }: Ready) =>
      s.send('apply', { candidate, shares: 'keep', approval });
    const results = await Promise.all([
      apply(there, first),
      apply(there, first),
      apply(here, second),
    ]);
    const codes = results.map((response) => response.statusCode);
    expect(codes.slice(0, 2).sort()).toEqual([200, 409]);
    expect(codes[2]).toBe(200);
    expect(await s.roots([s.top, s.child])).toEqual(new Set([s.to]));
    expect(await s.roots([back])).toEqual(new Set([s.from]));
  });

  it('does not move into a page that is being deleted', async () => {
    const s = await setup();
    const target = await s.page(s.to, s.to, 'Target');
    const input = s.candidate(s.top, s.from, target);
    const { approval } = (await s.preview(input)) as Ready;
    await deleteNodeFromMutation(s.both.context, {
      nodeId: target,
      rootId: s.to,
      deletedAt: new Date().toISOString(),
    });
    const response = await s.send('apply', {
      candidate: input,
      shares: 'keep',
      approval,
    });
    expect([403, 409]).toContain(response.statusCode);
    expect(await s.roots([s.top, s.child])).toEqual(new Set([s.from]));
  });
});
