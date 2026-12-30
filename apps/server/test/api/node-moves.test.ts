import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  compareString,
  generateFractionalIndex,
  generateId,
  getSpaceChildIndex,
  IdType,
  MutationStatus,
  pageAttributesSchema,
  type NodeAttributes,
  type SpaceAttributes,
  type SpaceMoveInput,
  type SpaceMovePreview,
  type SpaceMoveShares,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import {
  createNode,
  fetchNodeTree,
  updateNode,
} from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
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
type SpaceRole = 'admin' | 'editor' | 'collaborator' | 'viewer';

const inAnHour = () => new Date(Date.now() + 3_600_000);

/** Two Spaces of one workspace, both managed by the same person. */
const setup = async () => {
  const account = await createAccount({ name: 'Manager' });
  const { id: workspaceId } = await createWorkspace({ createdBy: account.id });
  const base = `/client/v1/workspaces/${workspaceId}`;
  const join = async (
    own: typeof account,
    role: 'owner' | 'collaborator' | 'guest'
  ) => {
    const user = await createUser({ account: own, workspaceId, role });
    const { token } = await createDevice({ accountId: own.id });
    return { id: user.id, accountId: own.id, token };
  };
  const manager = await join(account, 'owner');
  const person = async (
    name: string,
    role: 'collaborator' | 'guest' = 'collaborator'
  ) => join(await createAccount({ name }), role);

  const add = async (
    type: IdType,
    rootId: string | null,
    attributes: object
  ) => {
    const nodeId = generateId(type);
    expect(
      await createNode({
        workspaceId,
        userId: manager.id,
        nodeId,
        rootId: rootId ?? nodeId,
        attributes: attributes as NodeAttributes,
      })
    ).toBe(true);
    return nodeId;
  };
  const space = (name: string) =>
    add(IdType.Space, null, {
      type: 'space',
      name,
      visibility: 'private',
      collaborators: { [manager.id]: 'admin' },
    });
  const from = await space('Old');
  const to = await space('New');
  const page = (name: string, parentId: string, rootId = from) =>
    add(IdType.Page, rootId, { type: 'page', name, parentId });

  const send = (phase: 'preview' | 'apply', payload: object, token: string) =>
    app.inject({
      method: 'POST',
      url: `${base}/space-moves/${phase}`,
      headers: buildAuthHeader(token),
      payload,
    });
  const preview = async (input: SpaceMoveInput, token = manager.token) => {
    const response = await send('preview', input, token);
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as SpaceMovePreview;
  };
  const move = async (
    candidate: SpaceMoveInput,
    shares: SpaceMoveShares = 'keep',
    token = manager.token
  ) => {
    const { approval } = (await preview(candidate, token)) as Ready;
    const response = await send(
      'apply',
      { candidate, shares, approval },
      token
    );
    expect(response.statusCode, response.body).toBe(200);
  };

  const setRole = (spaceId: string, userId: string, role: SpaceRole) =>
    updateNode({
      nodeId: spaceId,
      workspaceId,
      userId: manager.id,
      updater: (node) => {
        if (node.type === 'space') node.collaborators[userId] = role;
        return node;
      },
    });
  const share = (
    pageId: string,
    viewerId: string,
    role: 'viewer' | 'editor' = 'viewer'
  ) =>
    database
      .insertInto('page_shares')
      .values({ page_id: pageId, viewer_id: viewerId, role })
      .execute();
  const opens = async (pageId: string, token: string) =>
    (
      await app.inject({
        url: `${base}/page-shares/${pageId}`,
        headers: buildAuthHeader(token),
      })
    ).statusCode === 200;
  const parentOf = async (id: string) => (await fetchNodeTree(id)).at(-2)?.id;
  return {
    workspaceId,
    base,
    manager,
    person,
    add,
    page,
    from,
    to,
    send,
    preview,
    move,
    setRole,
    share,
    opens,
    parentOf,
  };
};

/** What a device would send if an edit could change the parent. */
const editParent = async (nodeId: string, parentId: string) => {
  const updates = await database
    .selectFrom('node_updates')
    .select('data')
    .where('node_id', '=', nodeId)
    .execute();
  const ydoc = new YDoc();
  for (const { data } of updates) ydoc.applyUpdate(data);
  const current = pageAttributesSchema.parse(ydoc.getObject());
  const update = ydoc.update(pageAttributesSchema, { ...current, parentId })!;
  const createdAt = new Date().toISOString();
  return {
    id: generateId(IdType.Mutation),
    createdAt,
    type: 'node.update',
    data: {
      nodeId,
      updateId: generateId(IdType.Update),
      data: encodeState(update),
      createdAt,
    },
  };
};

describe('who can change the parent of a page', () => {
  // Their role in the Space of the page and in the other one, and where they
  // can move the page: inside its Space, and to the other.
  it.each<
    [
      string,
      SpaceRole | null,
      SpaceRole | null,
      within: boolean,
      across: boolean,
    ]
  >([
    ['manages both Spaces', 'admin', 'admin', true, true],
    ['manages only its Space', 'admin', 'editor', true, false],
    ['manages only the other Space', 'editor', 'admin', false, false],
    ['edits both Spaces', 'editor', 'editor', false, false],
    ['comments in both', 'collaborator', 'collaborator', false, false],
    ['reads both', 'viewer', 'viewer', false, false],
    ['was given the page alone, to edit', null, 'admin', false, false],
  ])('someone who %s', async (_, from, to, within, across) => {
    const s = await setup();
    const someone = await s.person('Someone');
    const headers = buildAuthHeader(someone.token);
    const parent = await s.page('Parent', s.from);
    const page = await s.page('Moving', s.from);
    if (from) await s.setRole(s.from, someone.id, from);
    else await s.share(page, someone.id, 'editor');
    if (to) await s.setRole(s.to, someone.id, to);

    const allowed = (statusCode: number) => {
      expect([200, 403]).toContain(statusCode);
      return statusCode === 200;
    };
    const answers: Record<string, boolean> = {};
    for (const [where, parentId] of [
      ['within', parent],
      ['across', s.to],
    ] as const) {
      const candidate = { nodeId: page, originalParentId: s.from, parentId };
      // Dragging, "Move to…" and pasting all send these.
      const preview = await s.send('preview', candidate, someone.token);
      answers[`preview ${where}`] = allowed(preview.statusCode);
      const list = await app.inject({
        url: `${s.base}/notion-repairs/followup/move-destinations`,
        query: { nodeId: page, parentId },
        headers,
      });
      answers[`list ${where}`] = allowed(list.statusCode);
      // What somebody else was shown is no approval for them: a manager gets
      // to review it, and anyone else is turned away.
      const { approval } = (await s.preview(candidate)) as Ready;
      const apply = await s.send(
        'apply',
        { candidate, shares: 'keep', approval },
        someone.token
      );
      expect(apply.statusCode).toBe(answers[`preview ${where}`] ? 409 : 403);
    }
    // What earlier versions of the app send.
    const earlier = await app.inject({
      method: 'POST',
      url: `${s.base}/notion-repairs/followup/preview`,
      headers,
      payload: {
        kind: 'parent',
        nodeId: page,
        originalParentId: s.from,
        parentId: parent,
      },
    });
    answers['earlier within'] = allowed(earlier.statusCode);
    expect(answers).toEqual({
      'preview within': within,
      'list within': within,
      'earlier within': within,
      'preview across': across,
      'list across': across,
    });

    // An ordinary edit never moves anything, whoever sends it.
    const edit = await app.inject({
      method: 'POST',
      url: `${s.base}/mutations`,
      headers,
      payload: { mutations: [await editParent(page, parent)] },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json().results[0].status).toBe(MutationStatus.FORBIDDEN);
    expect(await s.parentOf(page)).toBe(s.from);

    if (!within) return;
    await s.move(
      { nodeId: page, originalParentId: s.from, parentId: parent },
      'keep',
      someone.token
    );
    expect(await s.parentOf(page)).toBe(parent);
    if (!across) return;
    await s.move(
      { nodeId: page, originalParentId: parent, parentId: s.to },
      'keep',
      someone.token
    );
    expect(await s.parentOf(page)).toBe(s.to);
  });

  it('no Agent key, not even one of someone who manages the Space', async () => {
    const s = await setup();
    const parent = await s.page('Parent', s.from);
    const page = await s.page('Moving', s.from);
    const issued = await app.inject({
      method: 'POST',
      url: '/client/v1/accounts/agent-keys',
      headers: buildAuthHeader(s.manager.token),
      payload: {
        workspaceId: s.workspaceId,
        name: 'Key',
        expiresAt: inAnHour().toISOString(),
        scopes: { [s.from]: 'write', [s.to]: 'write' },
      },
    });
    expect(issued.statusCode, issued.body).toBe(201);
    const headers = buildAuthHeader(issued.json().token);
    const { revision } = await database
      .selectFrom('nodes')
      .select('revision')
      .where('id', '=', page)
      .executeTakeFirstOrThrow();
    const rename = (body: object) =>
      app.inject({
        method: 'PATCH',
        url: `/agent/v1/workspaces/${s.workspaceId}/nodes/${page}`,
        headers,
        payload: { name: 'Renamed', expectedRevision: revision, ...body },
      });
    await rename({ parentId: parent });
    expect(await s.parentOf(page)).toBe(s.from);
    const input = {
      nodeId: page,
      originalParentId: s.from,
      parentId: parent,
    };
    for (const [path, payload] of [
      ['space-moves/preview', input],
      ['notion-repairs/followup/preview', { kind: 'parent', ...input }],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: `${s.base}/${path}`,
        headers,
        payload,
      });
      expect(response.statusCode).toBe(401);
    }
  });
});

describe('moving inside a Space', () => {
  it('leaves everything below as it is, and is recorded once', async () => {
    const s = await setup();
    const parent = await s.page('Parent', s.from);
    const page = await s.page('Moving', s.from);
    const child = await s.page('Child', page);
    const readChild = () =>
      database
        .selectFrom('nodes')
        .selectAll()
        .where('id', '=', child)
        .executeTakeFirstOrThrow();
    const before = await readChild();
    const input = { nodeId: page, originalParentId: s.from, parentId: parent };
    expect(await s.preview(input)).toMatchObject({
      status: 'ready',
      isSameSpace: true,
      itemCount: 2,
      from: ['Old'],
      to: ['Old', 'Parent'],
      invitedAbove: 0,
      audience: { keep: { gains: [], loses: [], changes: [] } },
    });
    await s.move(input);
    expect((await fetchNodeTree(child)).map(({ id }) => id)).toEqual([
      s.from,
      parent,
      page,
      child,
    ]);
    expect(await readChild()).toEqual(before);
    expect(
      await database
        .selectFrom('access_history')
        .select(['target_id', 'actor_account_id', 'before', 'after'])
        .where('workspace_id', '=', s.workspaceId)
        .where('kind', '=', 'location')
        .execute()
    ).toEqual([
      {
        target_id: page,
        actor_account_id: s.manager.accountId,
        before: { parentId: s.from, spaceId: s.from },
        after: { parentId: parent, spaceId: s.from },
      },
    ]);
    // Nobody's device has to forget anything.
    expect(
      await database
        .selectFrom('node_tombstones')
        .select('id')
        .where('root_id', '=', s.from)
        .execute()
    ).toEqual([]);
  });

  it('says who gains and loses access around a shared page', async () => {
    const s = await setup();
    const guest = await s.person('Guest', 'guest');
    const shared = await s.page('Shared', s.from);
    const page = await s.page('Moving', s.from);
    await s.share(shared, guest.id);
    const named = [{ name: 'Guest' }];

    const into = { nodeId: page, originalParentId: s.from, parentId: shared };
    expect(await s.preview(into)).toMatchObject({
      audience: { keep: { gains: named, loses: [], changes: [] } },
    });
    expect(await s.opens(page, guest.token)).toBe(false);
    await s.move(into);
    expect(await s.opens(page, guest.token)).toBe(true);

    const out = { nodeId: page, originalParentId: shared, parentId: s.from };
    expect(await s.preview(out)).toMatchObject({
      audience: { keep: { gains: [], loses: named, changes: [] } },
    });
    await s.move(out);
    expect(await s.opens(page, guest.token)).toBe(false);
  });

  it('keeps or ends the shares of the page itself, as chosen', async () => {
    const s = await setup();
    const guest = await s.person('Guest', 'guest');
    const parent = await s.page('Parent', s.from);
    const page = await s.page('Moving', s.from);
    await s.share(page, guest.id);
    const input = { nodeId: page, originalParentId: s.from, parentId: parent };
    expect(await s.preview(input)).toMatchObject({
      shares: { people: 1 },
      audience: { keep: { loses: [] }, remove: { loses: [{ name: 'Guest' }] } },
    });
    await s.move(input, 'keep');
    expect(await s.opens(page, guest.token)).toBe(true);
    await s.move(
      { nodeId: page, originalParentId: parent, parentId: s.from },
      'remove'
    );
    expect(await s.opens(page, guest.token)).toBe(false);
  });

  it('counts the people invited to a page above, once each', async () => {
    const s = await setup();
    const above = await s.page('Above', s.from);
    const parent = await s.page('Parent', above);
    const page = await s.page('Moving', s.from);
    const invite = (pageId: string, email: string) =>
      database
        .insertInto('page_invitations')
        .values({
          page_id: pageId,
          email,
          token_hash: generateId(IdType.Update),
          role: 'viewer',
          inviter_id: s.manager.id,
          expires_at: inAnHour(),
        })
        .execute();
    const input = { nodeId: page, originalParentId: s.from, parentId: parent };
    const { approval } = (await s.preview(input)) as Ready;
    await invite(above, 'one@example.com');
    await invite(parent, 'one@example.com');
    await invite(parent, 'two@example.com');
    expect(await s.preview(input)).toMatchObject({ invitedAbove: 2 });
    // Whoever approved the move had not been told of them.
    const response = await s.send(
      'apply',
      { candidate: input, shares: 'keep', approval },
      s.manager.token
    );
    expect(response.statusCode).toBe(409);
    expect(await s.parentOf(page)).toBe(s.from);
  });

  it('refuses places inside itself, where it is and in a database', async () => {
    const s = await setup();
    const page = await s.page('Moving', s.from);
    const child = await s.page('Child', page);
    const tasks = await s.add(IdType.Database, s.from, {
      type: 'database',
      name: 'Tasks',
      parentId: s.from,
      fields: {},
    });
    const row = await s.add(IdType.Record, s.from, {
      type: 'record',
      name: 'Row',
      parentId: tasks,
      databaseId: tasks,
      fields: {},
    });
    for (const [parentId, reason] of [
      [child, 'cycle'],
      [page, 'cycle'],
      [s.from, 'same-parent'],
      [tasks, 'unsupported-parent'],
    ] as const)
      expect(
        await s.preview({ nodeId: page, originalParentId: s.from, parentId })
      ).toEqual({ status: 'blocked', reason });
    // The body of a row can hold a page, as it always could.
    await s.move({ nodeId: page, originalParentId: s.from, parentId: row });
    expect(await s.parentOf(page)).toBe(row);
  });
});

describe('the place among the siblings', () => {
  /** The names below a parent, in the order the sidebar shows them. */
  const readOrder = async (spaceId: string, parentId: string) => {
    const space = await database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', spaceId)
      .executeTakeFirstOrThrow();
    const { children = {} } = space.attributes as SpaceAttributes;
    const rows = await database
      .selectFrom('nodes')
      .select(['id', 'attributes'])
      .where('parent_id', '=', parentId)
      .execute();
    let last: string | null = null;
    return rows
      .sort((a, b) => compareString(a.id, b.id))
      .map(({ id, attributes }) => {
        last = generateFractionalIndex(last, null);
        const { name } = attributes as { name: string };
        return { name, index: children[id]?.index ?? last };
      })
      .sort((a, b) => compareString(a.index, b.index))
      .map(({ name }) => name);
  };

  it.each(['the same', 'another'])(
    'is written with a move to %s Space',
    async (where) => {
      const s = await setup();
      const spaceId = where === 'another' ? s.to : s.from;
      const parent = await s.page('Parent', spaceId, spaceId);
      const a = await s.page('A', parent, spaceId);
      await s.page('B', parent, spaceId);
      for (const [name, after] of [
        ['After A', a],
        ['First', null],
        ['Last', 'last'],
      ] as const)
        await s.move({
          nodeId: await s.page(name, s.from),
          originalParentId: s.from,
          parentId: parent,
          after,
        });
      expect(await readOrder(spaceId, parent)).toEqual([
        'First',
        'A',
        'After A',
        'B',
        'Last',
      ]);
    }
  );

  it('has to be chosen again when the sibling has gone', async () => {
    const s = await setup();
    const parent = await s.page('Parent', s.from);
    const elsewhere = await s.page('Elsewhere', s.from);
    const page = await s.page('Moving', s.from);
    expect(
      await s.preview({
        nodeId: page,
        originalParentId: s.from,
        parentId: parent,
        after: elsewhere,
      })
    ).toEqual({ status: 'blocked', reason: 'position-changed' });
  });

  it('can follow an item that has the same index as the next', () => {
    const same = {
      b: { id: 'b', index: 'a0' },
      c: { id: 'c', index: 'a0' },
    };
    const index = getSpaceChildIndex(same, ['b', 'c', 'x'], 'x', 'b');
    expect(compareString(index, 'a0')).toBe(1);
  });
});
