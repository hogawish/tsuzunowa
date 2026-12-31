import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  extractNodeRole,
  generateId,
  IdType,
  type NodeAttributes,
  type SpaceMoveInput,
  type SpaceMovePreview,
  type SpaceMoveShares,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { getUserSpaceGroupRoles } from '@colanode/server/lib/groups';
import { createNode, fetchNodeTree, mapNode } from '@colanode/server/lib/nodes';
import { canReadExportTree } from '@colanode/server/lib/page-export';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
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

type Ready = Extract<SpaceMovePreview, { status: 'ready' }>;

/**
 * In the Space Old: Shared › Files › Plans, with a page, a database and a file
 * at every level that can hold one. Everyone reads some of it, each through
 * something else.
 */
const setup = async () => {
  const account = await createAccount({ name: 'Manager' });
  const { id: workspaceId } = await createWorkspace({ createdBy: account.id });
  const base = `/client/v1/workspaces/${workspaceId}`;
  const person = async (
    name: string,
    role: 'owner' | 'collaborator' | 'guest' = 'guest'
  ) => {
    const own = role === 'owner' ? account : await createAccount({ name });
    const user = await createUser({ account: own, workspaceId, role });
    const { token } = await createDevice({ accountId: own.id });
    return { id: user.id, name, headers: buildAuthHeader(token) };
  };
  const manager = await person('Manager', 'owner');
  const editor = await person('Editor', 'collaborator');
  const reader = await person('Reader', 'collaborator');
  const nextOnly = await person('Next only', 'collaborator');
  const both = await person('Both', 'collaborator');
  const pageOnly = await person('Page only');
  const withFolders = await person('With folders');
  const inGroup = await person('In group');
  const ownPage = await person('Own page');
  const outsider = await person('Outsider');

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
  const space = (name: string, roles: Record<string, string>) =>
    add(IdType.Space, null, {
      type: 'space',
      name,
      visibility: 'private',
      collaborators: { [manager.id]: 'admin', ...roles },
    });
  const from = await space('Old', {
    [editor.id]: 'editor',
    [reader.id]: 'viewer',
    [both.id]: 'viewer',
  });
  const to = await space('New', {
    [nextOnly.id]: 'viewer',
    [both.id]: 'viewer',
  });
  const page = (name: string, parentId: string, rootId = from) =>
    add(IdType.Page, rootId, { type: 'page', name, parentId });
  const folder = (name: string, parentId: string, rootId = from) =>
    add(IdType.Folder, rootId, { type: 'folder', name, parentId });
  const db = (name: string, parentId: string) =>
    add(IdType.Database, from, {
      type: 'database',
      name,
      parentId,
      fields: {},
    });
  const row = (name: string, parentId: string) =>
    add(IdType.Record, from, {
      type: 'record',
      name,
      parentId,
      databaseId: parentId,
      fields: {},
    });
  const file = (parentId: string) =>
    createFileNode({
      workspaceId,
      userId: manager.id,
      parentId,
      rootId: from,
      size: 1,
    });
  const share = (pageId: string, viewerId: string, folders = false) =>
    database
      .insertInto('page_shares')
      .values({
        page_id: pageId,
        viewer_id: viewerId,
        role: 'editor',
        include_folder_descendants: folders,
      })
      .execute();
  const shareWithGroup = async (pageId: string, memberId: string) => {
    const by = {
      workspace_id: workspaceId,
      group_id: generateId(IdType.Space),
      created_by: manager.id,
    };
    await database
      .insertInto('workspace_groups')
      .values({
        id: by.group_id,
        workspace_id: workspaceId,
        name: 'Group',
        description: '',
        created_by: manager.id,
        updated_by: manager.id,
      })
      .execute();
    await database
      .insertInto('workspace_group_members')
      .values({ ...by, user_id: memberId })
      .execute();
    await database
      .insertInto('workspace_group_grants')
      .values({
        ...by,
        target_id: pageId,
        role: 'viewer',
        include_folder_descendants: true,
      })
      .execute();
  };

  const shared = await page('Shared', from);
  const files = await folder('Files', shared);
  const plans = await folder('Plans', files);
  const note = await page('Note', files);
  const noteDb = await db('Note tasks', note);
  const noteFolder = await folder('In note', note);
  const deep = await page('Deep', noteFolder);
  const filesDb = await db('File list', files);
  const filesRow = await row('Row', filesDb);
  const rowPage = await page('Page in a row', filesRow);
  const plan = await page('Plan', plans);
  const upload = await file(files);
  const documents = await folder('Documents', shared);
  await file(documents);
  await db('Document list', documents);
  const empty = await folder('Empty', shared);

  await share(shared, pageOnly.id);
  await share(shared, withFolders.id, true);
  await shareWithGroup(shared, inGroup.id);
  await share(plan, ownPage.id);

  const people = [
    editor,
    reader,
    nextOnly,
    both,
    pageOnly,
    withFolders,
    inGroup,
    ownPage,
    outsider,
  ];
  const isInside = async (id: string, itemId: string) =>
    (await fetchNodeTree(id)).some((above) => above.id === itemId);
  /** What each person can read of an item, by the rules the server applies. */
  const reads = async (itemId: string) => {
    const rows = await database
      .selectFrom('nodes')
      .select(['id', 'type'])
      .where('workspace_id', '=', workspaceId)
      .where('type', 'in', ['page', 'folder', 'database', 'record', 'file'])
      .execute();
    const inside = [];
    for (const row of rows)
      if (await isInside(row.id, itemId)) inside.push(row);
    const all = new Map<string, Set<string>>();
    for (const { id, name, headers } of people) {
      const seen = new Set<string>();
      const roles = await getUserSpaceGroupRoles(workspaceId, id);
      for (const { id: nodeId, type } of inside) {
        const tree = (await fetchNodeTree(nodeId)).map(mapNode);
        const can =
          type === 'page'
            ? (
                await app.inject({
                  url: `${base}/page-shares/${nodeId}`,
                  headers,
                })
              ).statusCode === 200
            : type === 'file' || type === 'folder'
              ? !!extractNodeRole(tree, id, roles)
              : await canReadExportTree(tree, id);
        if (can) seen.add(nodeId);
      }
      all.set(name, seen);
    }
    return all;
  };

  const send = (phase: 'preview' | 'apply', payload: object, who = manager) =>
    app.inject({
      method: 'POST',
      url: `${base}/space-moves/${phase}`,
      headers: who.headers,
      payload,
    });
  const candidate = async (
    nodeId: string,
    parentId: string
  ): Promise<SpaceMoveInput> => ({
    nodeId,
    originalParentId: (await fetchNodeTree(nodeId)).at(-2)!.id,
    parentId,
  });
  const preview = async (nodeId: string, parentId: string) => {
    const response = await send('preview', await candidate(nodeId, parentId));
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as SpaceMovePreview;
  };
  /**
   * Moves it, and compares what the review said with what each person could
   * read before and can read after.
   */
  const moveAndCompare = async (
    nodeId: string,
    parentId: string,
    shares: SpaceMoveShares = 'keep'
  ) => {
    const isFolder = (await fetchNodeTree(nodeId)).at(-1)!.type === 'folder';
    const before = await reads(nodeId);
    const review = (await preview(nodeId, parentId)) as Ready;
    const applied = await send('apply', {
      candidate: await candidate(nodeId, parentId),
      shares,
      approval: review.approval,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    const after = await reads(nodeId);

    const said = review.audience[shares];
    const names = (list: { name: string }[] = []) =>
      list.map(({ name }) => name).sort();
    const actual = {
      gains: [] as string[],
      loses: [] as string[],
      more: [] as string[],
      less: [] as string[],
    };
    for (const { name } of people) {
      const old = before.get(name)!;
      const next = after.get(name)!;
      const kept = [...old].some((id) => next.has(id));
      // A page is seen or not. A folder is what someone reads inside it.
      const saw = isFolder ? old.size > 0 : old.has(nodeId);
      const sees = isFolder ? next.size > 0 : next.has(nodeId);
      const gone = [...old].some((id) => !next.has(id));
      const added = [...next].some((id) => !old.has(id));
      if (saw && !sees) actual.loses.push(name);
      else if (!saw && sees) actual.gains.push(name);
      else if (kept && gone) actual.less.push(name);
      if (saw && sees && added) actual.more.push(name);
    }
    // What is shared on its own stays readable, which the review says beside
    // the name instead of leaving the person out.
    const without = (list: string[]) => list.filter((n) => n !== ownPage.name);
    expect({
      gains: without(names(said.gains)),
      loses: without(names(said.loses)),
      more: without(names(said.moreInside)),
      less: without(names(said.lessInside)),
    }).toEqual({
      gains: without(actual.gains.sort()),
      loses: without(actual.loses.sort()),
      more: without(actual.more.sort()),
      less: without(actual.less.sort()),
    });
    return { review, before, after, said, names };
  };

  return {
    workspaceId,
    base,
    from,
    to,
    page,
    folder,
    db,
    share,
    send,
    preview,
    candidate,
    moveAndCompare,
    editor,
    reader,
    outsider,
    manager,
    ownPage,
    ids: {
      shared,
      files,
      plans,
      plan,
      note,
      noteDb,
      deep,
      filesDb,
      filesRow,
      rowPage,
      upload,
      documents,
      empty,
    },
  };
};

const sharedReaders = ['In group', 'With folders'];

describe('moving a folder', () => {
  it('names those who lose the pages in it, and those who get them back', async () => {
    const s = await setup();
    const out = await s.moveAndCompare(s.ids.files, s.from);
    // Whoever has the page above without its folders never saw any of it.
    expect(out.names(out.said.loses)).toEqual(sharedReaders);
    expect(out.said.gains).toEqual([]);
    expect(out.review.itemCount).toBe(11);

    const back = await s.moveAndCompare(s.ids.files, s.ids.shared);
    expect(back.names(back.said.gains)).toEqual(sharedReaders);
  });

  it('counts a share that reaches everything below its page', async () => {
    const s = await setup();
    // Both see Old. One can edit whatever is below Shared, whichever it is.
    await s.share(s.ids.shared, s.reader.id);
    await database
      .updateTable('page_shares')
      .set({ include_everything: true })
      .where('viewer_id', 'in', [s.reader.id, s.outsider.id])
      .execute();
    const out = await s.preview(s.ids.files, s.from);
    expect((out as Ready).audience.keep.changes).toMatchObject([
      { name: 'Reader', from: 'editor', to: 'viewer' },
    ]);
    const moved = await s.moveAndCompare(s.ids.files, s.from);
    expect(moved.said.changes).toHaveLength(1);
    const back = await s.preview(s.ids.files, s.ids.shared);
    expect((back as Ready).audience.keep.changes).toMatchObject([
      { name: 'Reader', from: 'viewer', to: 'editor' },
    ]);
  });

  it('counts a folder that lies in another folder', async () => {
    const s = await setup();
    const { said, names } = await s.moveAndCompare(s.ids.plans, s.from);
    expect(names(said.loses)).toEqual(sharedReaders);
  });

  it('says so when nobody reads anything else', async () => {
    const s = await setup();
    // Those without pages, then one from a folder to another below the page.
    for (const [id, parentId] of [
      [s.ids.documents, s.from],
      [s.ids.empty, s.from],
      [s.ids.empty, s.ids.shared],
      [s.ids.plans, s.ids.empty],
    ] as const) {
      const { said } = await s.moveAndCompare(id, parentId);
      expect(said).toEqual({
        gains: [],
        loses: [],
        changes: [],
        moreInside: [],
        lessInside: [],
      });
    }
  });

  it('goes to another Space with everything in it', async () => {
    const s = await setup();
    const { said, names, after } = await s.moveAndCompare(s.ids.files, s.to);
    expect(names(said.gains)).toEqual(['Next only']);
    expect(names(said.loses)).toEqual(
      ['Editor', 'Reader', ...sharedReaders].sort()
    );
    expect(after.get('Next only')!.size).toBe(11);
    const roots = await database
      .selectFrom('nodes')
      .select('root_id')
      .distinct()
      .where('id', 'in', Object.values(s.ids))
      .execute();
    expect(roots.map((row) => row.root_id).sort()).toEqual(
      [s.from, s.to].sort()
    );
  });

  it('tells apart those who keep only some of what is inside', async () => {
    const s = await setup();
    const target = await s.page('Target', s.to, s.to);
    // Reads all of Old, and only the pages once the folder is in New.
    await s.share(target, s.editor.id, true);
    const { said, names } = await s.moveAndCompare(s.ids.files, target);
    expect(said.changes).toMatchObject([
      { name: 'Editor', from: 'editor', to: 'viewer' },
    ]);
    expect(names(said.lessInside)).toEqual(['Editor']);
  });

  it('ends or keeps the shares on the pages in it, as chosen', async () => {
    const s = await setup();
    const kept = await s.moveAndCompare(s.ids.plans, s.from);
    expect(kept.review.shares).toEqual({
      people: 1,
      groups: 0,
      invitations: 0,
    });
    expect(kept.after.get('Own page')).toEqual(new Set([s.ids.plan]));
    const ended = await s.moveAndCompare(s.ids.plans, s.ids.shared, 'remove');
    expect(ended.names(ended.said.loses)).toEqual(['Own page']);
    expect(ended.after.get('Own page')).toEqual(new Set());
  });

  it('refuses places in itself, in a row and in a database', async () => {
    const s = await setup();
    for (const [parentId, reason] of [
      [s.ids.files, 'cycle'],
      [s.ids.plans, 'cycle'],
      [s.ids.deep, 'cycle'],
      [s.ids.shared, 'same-parent'],
    ] as const)
      expect(await s.preview(s.ids.files, parentId)).toEqual({
        status: 'blocked',
        reason,
      });
    for (const parentId of [s.ids.filesDb, s.ids.filesRow])
      expect(await s.preview(s.ids.documents, parentId)).toEqual({
        status: 'blocked',
        reason: 'unsupported-parent',
      });
  });

  it('is offered places, and only to people who manage the Space', async () => {
    const s = await setup();
    const list = (headers: typeof s.manager.headers) =>
      app.inject({
        url: `${s.base}/notion-repairs/followup/move-destinations`,
        query: { nodeId: s.ids.files, parentId: s.ids.shared },
        headers,
      });
    const offered = await list(s.manager.headers);
    expect(offered.statusCode, offered.body).toBe(200);
    expect(
      (offered.json() as { items: { id: string }[] }).items
        .map(({ id }) => id)
        .sort()
    ).toEqual([s.ids.documents, s.ids.empty].sort());
    expect((await list(s.editor.headers)).statusCode).toBe(403);
    expect(
      (
        await s.send(
          'preview',
          await s.candidate(s.ids.files, s.from),
          s.editor
        )
      ).statusCode
    ).toBe(403);
  });

  it('brings in nobody by an invitation, which reaches past no folder', async () => {
    const s = await setup();
    const page = await s.page('Invited', s.from);
    await database
      .insertInto('page_invitations')
      .values({
        page_id: page,
        email: 'one@example.com',
        token_hash: generateId(IdType.Update),
        role: 'viewer',
        inviter_id: s.manager.id,
        expires_at: new Date(Date.now() + 3_600_000),
      })
      .execute();
    expect(await s.preview(s.ids.files, page)).toMatchObject({
      invitedAbove: 0,
    });
    expect(await s.preview(s.ids.note, page)).toMatchObject({
      invitedAbove: 1,
    });
  });

  it('does one of two moves made at once, and never leaves a circle', async () => {
    const s = await setup();
    const a = await s.folder('A', s.from);
    const b = await s.folder('B', s.from);
    const plan = async (nodeId: string, parentId: string) => ({
      candidate: await s.candidate(nodeId, parentId),
      shares: 'keep',
      approval: ((await s.preview(nodeId, parentId)) as Ready).approval,
    });
    const answers = await Promise.all(
      [await plan(a, b), await plan(b, a)].map((body) => s.send('apply', body))
    );
    expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([
      200, 409,
    ]);
  });
});

describe('moving a page or a database past a folder', () => {
  it('names those who see more or less of what is inside', async () => {
    const s = await setup();
    // Its database is reached by the share only without a folder in between.
    const up = await s.moveAndCompare(s.ids.note, s.ids.shared);
    expect(up.names(up.said.gains)).toEqual(['Page only']);
    expect(up.names(up.said.moreInside)).toEqual(sharedReaders);
    const down = await s.moveAndCompare(s.ids.note, s.ids.files);
    expect(down.names(down.said.loses)).toEqual(['Page only']);
    expect(down.names(down.said.lessInside)).toEqual(sharedReaders);
  });

  it('counts a database in a folder for people of the Space only', async () => {
    const s = await setup();
    const { said, names } = await s.moveAndCompare(s.ids.filesDb, s.ids.shared);
    expect(names(said.gains)).toEqual(['Page only', ...sharedReaders].sort());
  });
});
