import { sql } from 'kysely';
import { afterAll, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  MutationStatus,
  type DatabaseAttributes,
  type FieldValue,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { createRecordResults } from '@colanode/server/data/migrations/00088-create-record-results';
import {
  createNode,
  deleteNodeFromMutation,
  updateNode,
} from '@colanode/server/lib/nodes';
import {
  calculateSpace,
  findChangedSpaces,
} from '@colanode/server/lib/record-results';
import { jobService } from '@colanode/server/services/job-service';
import { RecordResultsSynchronizer } from '@colanode/server/synchronizers/record-results';
import type { WorkspaceContext } from '@colanode/server/types/api';

import { seedAgent } from '../helpers/agent';
import { buildTestApp } from '../helpers/app';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createPageNode,
  createSpaceNode,
  createUser,
  createWorkspace,
} from '../helpers/seed';
import { textOf } from '../helpers/zip';

const app = buildTestApp();
afterAll(() => app.close());

const archive = async (
  workspaceId: string,
  headers: ReturnType<typeof buildAuthHeader>,
  nodeId: string,
  archived: boolean
) => {
  const response = await app.inject({
    method: 'POST',
    url: `/client/v1/workspaces/${workspaceId}/node-archives/apply`,
    headers,
    payload: { nodeId, archived },
  });
  expect(response.json(), response.body).toEqual({ status: 'applied' });
};

type Place = { workspaceId: string; userId: string };

// Nothing else in an answer looks like this.
const SECRET = 73_501.25;

/**
 * A database of projects under one page, with rollups over the tasks under
 * another. Sharing the first page alone must not tell anything about the tasks.
 */
const seedProjects = async (
  place: Place,
  rootId: string,
  taskRoot = rootId
) => {
  const projectPage = await createPageNode({
    ...place,
    rootId,
    parentId: rootId,
  });
  const taskPage = await createPageNode({
    ...place,
    rootId: taskRoot,
    parentId: taskRoot,
  });
  const make = async (
    type: 'database' | 'record',
    root: string,
    parentId: string,
    attributes: object
  ) => {
    const nodeId = generateId(
      type === 'database' ? IdType.Database : IdType.Record
    );
    expect(
      await createNode({
        ...place,
        nodeId,
        rootId: root,
        attributes: { type, parentId, name: 'Made up', ...attributes } as never,
      })
    ).toBe(true);
    return nodeId;
  };
  const hours = generateId(IdType.Field);
  const relation = generateId(IdType.Field);
  const count = generateId(IdType.Field);
  const sum = generateId(IdType.Field);
  const tasks = await make('database', taskRoot, taskPage, {
    fields: {
      [hours]: { id: hours, type: 'number', name: 'Hours', index: 'a0' },
    },
  });
  const addTask = (value: number) =>
    make('record', taskRoot, tasks, {
      databaseId: tasks,
      fields: { [hours]: { type: 'number', value } },
    });
  const first = await addTask(SECRET - 1);
  const second = await addTask(1);
  const rollup = (id: string, index: string, settings: object) => ({
    id,
    type: 'rollup',
    name: `Rollup ${index}`,
    index,
    relationFieldId: relation,
    ...settings,
  });
  const projects = await make('database', rootId, projectPage, {
    fields: {
      [relation]: {
        id: relation,
        type: 'relation',
        name: 'Tasks',
        index: 'a0',
        databaseId: tasks,
      },
      [count]: rollup(count, 'a1', { aggregation: 'count' }),
      [sum]: rollup(sum, 'a2', { aggregation: 'sum', targetFieldId: hours }),
    },
  });
  const project = await make('record', rootId, projects, {
    databaseId: projects,
    fields: { [relation]: { type: 'string_array', value: [first, second] } },
  });
  return {
    addTask,
    projectPage,
    taskPage,
    tasks,
    projects,
    project,
    first,
    hours,
    relation,
    count,
    sum,
  };
};

it('shows a guest the rollups of a shared page only while the rows behind them are shared too', async () => {
  const [owner, guest] = [await createAccount(), await createAccount()];
  const workspace = await createWorkspace({ createdBy: owner.id });
  const admin = await createUser({
    account: owner,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const viewer = await createUser({
    account: guest,
    workspaceId: workspace.id,
    role: 'guest',
  });
  const headers = buildAuthHeader(
    (await createDevice({ accountId: owner.id })).token
  );
  const guestHeaders = buildAuthHeader(
    (await createDevice({ accountId: guest.id })).token
  );
  const place = { workspaceId: workspace.id, userId: admin.id };
  const rootId = await createSpaceNode(place);
  const seeded = await seedProjects(place, rootId);
  const base = `/client/v1/workspaces/${workspace.id}/page-shares`;
  const share = async (page: string, enabled: boolean) => {
    const response = await app.inject({
      method: 'PUT',
      url: `${base}/${page}/viewers`,
      headers,
      payload: { viewerId: viewer.id, enabled },
    });
    expect(response.statusCode, response.body).toBe(200);
  };
  const view = async (auth = guestHeaders) => {
    const response = await app.inject({
      url: `${base}/${seeded.projectPage}/databases/${seeded.projects}`,
      headers: auth,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response;
  };
  const exported = async (auth = guestHeaders, id = seeded.project) => {
    const response = await app.inject({
      url: `${base}/${id}/export?offset=0`,
      headers: auth,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response;
  };
  const cells = (sum: number) => ({
    [seeded.count]: { value: 2, isCalculating: false },
    [seeded.sum]: { value: sum, isCalculating: false },
  });
  const answers = (sum: number) => ({
    [seeded.count]: {
      status: 'ready',
      value: 2,
      aggregation: 'count',
      relationFieldId: seeded.relation,
      targetFieldId: null,
    },
    [seeded.sum]: {
      status: 'ready',
      value: sum,
      aggregation: 'sum',
      relationFieldId: seeded.relation,
      targetFieldId: seeded.hours,
    },
  });
  expect(await calculateSpace(rootId)).toBe(true);

  await share(seeded.projectPage, true);
  const closed = await view();
  expect(closed.json().rollups.values).toEqual({});
  expect(closed.json().rollups.unavailable.sort()).toEqual(
    [seeded.count, seeded.sum].sort()
  );
  expect(closed.body).not.toContain(String(SECRET));
  // Without a result there are no settings either.
  expect(closed.json().database.fields[seeded.sum]).toEqual({
    id: seeded.sum,
    type: 'rollup',
    name: 'Rollup a2',
    index: 'a2',
  });
  expect(closed.body).not.toContain(seeded.hours);
  expect((await exported()).json().rollups).toEqual({});
  expect((await exported(guestHeaders, seeded.projects)).body).not.toContain(
    seeded.hours
  );

  // The owner reads the same page with the results.
  expect((await view(headers)).json().rollups.values[seeded.project]).toEqual(
    cells(SECRET)
  );
  expect((await exported(headers)).json().rollups).toEqual(answers(SECRET));

  await share(seeded.taskPage, true);
  const open = (await view()).json();
  expect(open.rollups.values[seeded.project]).toEqual(cells(SECRET));
  expect(open.database.fields[seeded.sum]).toMatchObject({
    relationFieldId: seeded.relation,
    targetFieldId: seeded.hours,
    aggregation: 'sum',
  });
  expect((await exported()).json().rollups).toEqual(answers(SECRET));
  // The results are not among the values, which an import would save.
  expect(Object.keys((await exported()).json().values)).toEqual([
    seeded.relation,
  ]);

  await updateNode({
    ...place,
    nodeId: seeded.first,
    updater: (attributes) => {
      if (attributes.type !== 'record') return null;
      const fields: Record<string, FieldValue> = attributes.fields;
      fields[seeded.hours] = { type: 'number', value: 4 };
      return attributes;
    },
  });
  // Until the server has worked it out, the old result is not passed off as new.
  expect(
    (await view()).json().rollups.values[seeded.project][seeded.sum]
  ).toEqual({ value: SECRET, isCalculating: true });
  const pending = (await exported()).json().rollups[seeded.sum];
  expect(pending.status).toBe('calculating');
  expect(pending).not.toHaveProperty('value');
  expect(await calculateSpace(rootId)).toBe(true);
  expect((await view()).json().rollups.values[seeded.project]).toEqual(
    cells(5)
  );

  await archive(workspace.id, headers, seeded.taskPage, true);
  expect((await view()).json().rollups.values[seeded.project]).toEqual(
    cells(5)
  );
  expect((await exported()).json().rollups).toEqual(answers(5));

  // Whether it is archived changes nothing about who may read it.
  await share(seeded.taskPage, false);
  expect((await view()).json().rollups.values).toEqual({});
  expect((await exported()).json().rollups).toEqual({});
  await archive(workspace.id, headers, seeded.taskPage, false);
  expect((await view()).json().rollups.values).toEqual({});
});

it('writes rollups to static web pages for those who can read the rows behind them', async () => {
  const [owner, guest] = [await createAccount(), await createAccount()];
  const workspace = await createWorkspace({ createdBy: owner.id });
  const workspaceId = workspace.id;
  const admin = await createUser({
    account: owner,
    workspaceId,
    role: 'owner',
  });
  const viewer = await createUser({
    account: guest,
    workspaceId,
    role: 'guest',
  });
  const signIn = async (accountId: string) =>
    buildAuthHeader((await createDevice({ accountId })).token);
  const headers = await signIn(owner.id);
  const guestHeaders = await signIn(guest.id);
  const place = { workspaceId, userId: admin.id };
  const rootId = await createSpaceNode(place);
  const seeded = await seedProjects(place, rootId);
  const { projects, projectPage, taskPage, sum } = seeded;
  const add = async (type: IdType, attributes: object) => {
    const nodeId = generateId(type);
    const made = { ...place, nodeId, rootId, attributes: attributes as never };
    expect(await createNode(made)).toBe(true);
    return nodeId;
  };
  await add(IdType.Record, {
    type: 'record',
    parentId: projects,
    databaseId: projects,
    name: 'Without tasks',
    fields: {},
  });
  const filters = {
    f: {
      id: 'f',
      type: 'field' as const,
      fieldId: sum,
      operator: 'is_greater_than',
      value: 100,
    },
  };
  // The relation itself is not on show.
  const view = await add(IdType.DatabaseView, {
    type: 'database_view',
    parentId: projects,
    name: 'Large ones',
    index: 'a0',
    layout: 'table',
    fields: {
      [seeded.relation]: { id: seeded.relation, display: false },
    },
    filters,
  });
  const setFilters = (next: typeof filters | object) =>
    updateNode({
      ...place,
      nodeId: view,
      updater: (attributes) =>
        attributes.type === 'database_view'
          ? { ...attributes, filters: { ...next } }
          : null,
    });
  await calculateSpace(rootId);

  const base = `/client/v1/workspaces/${workspaceId}/page-shares`;
  const share = async (page: string, enabled: boolean) => {
    const response = await app.inject({
      method: 'PUT',
      url: `${base}/${page}/viewers`,
      headers,
      payload: { viewerId: viewer.id, enabled },
    });
    expect(response.statusCode, response.body).toBe(200);
  };
  const post = (url: string, auth: typeof headers, payload: object = {}) =>
    app.inject({ method: 'POST', url: base + url, headers: auth, payload });
  const fetchFile = async (ticket: string) => {
    const file = await app.inject({ url: `/client/v1/static-sites/${ticket}` });
    expect(file.statusCode).toBe(200);
    return textOf(file.rawPayload);
  };
  const exported = async (auth: typeof headers, id = projectPage) =>
    fetchFile((await post(`/${id}/static-site`, auth)).json().ticket);

  const filtered = await exported(headers);
  expect(filtered).toContain(`data-key="${SECRET}"`);
  expect(filtered).toContain('title="Sum of Hours in Tasks"');
  expect(filtered).toContain('title="Number of rows in Tasks"');
  // A row that the filter hides is nowhere in the archive.
  expect(filtered).not.toContain('Without tasks');
  // A row that is exported by itself has them too.
  const alone = await exported(headers, seeded.project);
  expect(alone).toContain(String(SECRET));
  expect(alone).toContain('title="Sum of Hours in Tasks"');

  await share(projectPage, true);
  // For somebody who cannot tell, no row matches, as in the app.
  expect(await exported(guestHeaders)).not.toContain('class="row-link"');
  await setFilters({});
  const closed = await exported(guestHeaders);
  expect(closed).toContain('Without tasks');
  expect(closed).toContain('Not available');
  expect(closed).not.toContain(String(SECRET));
  expect(closed).not.toContain('Hours');
  expect(await exported(guestHeaders, seeded.project)).not.toContain(
    String(SECRET)
  );

  // One that the server keeps is not handed out after the rows are closed.
  await share(taskPage, true);
  const kept = `/${projectPage}/static-site`;
  const { id } = (await post(kept, guestHeaders, { keep: true })).json();
  const ticket = () => post(`${kept}/${id}/ticket`, guestHeaders);
  await vi.waitFor(async () => expect((await ticket()).statusCode).toBe(200), {
    timeout: 10_000,
  });
  expect(await fetchFile((await ticket()).json().ticket)).toContain(
    String(SECRET)
  );
  await share(taskPage, false);
  expect((await ticket()).statusCode).toBe(403);

  await updateNode({
    ...place,
    nodeId: seeded.first,
    updater: (attributes) => {
      if (attributes.type !== 'record') return null;
      const fields: Record<string, FieldValue> = attributes.fields;
      fields[seeded.hours] = { type: 'number', value: 4 };
      return attributes;
    },
  });
  const pending = await exported(headers);
  expect(pending).toContain('Calculating');
  expect(pending).not.toContain('Rows may be missing');
  expect(pending).not.toContain(String(SECRET));
  await setFilters(filters);
  expect(await exported(headers)).toContain('Rows may be missing');
  await calculateSpace(rootId);
  await setFilters({});
  expect(await exported(headers)).toContain('data-key="5"');
});

it('gives an agent the rollups of a row, and nothing out of another Space', async () => {
  const agent = await seedAgent(app, '127.33');
  const place = { workspaceId: agent.workspaceId, userId: agent.userId };
  const near = await seedProjects(place, agent.space);
  const read = async (by: typeof agent.read, id: string) => {
    const response = await by('GET', id);
    expect(response.statusCode, response.body).toBe(200);
    return response;
  };
  await calculateSpace(agent.space);
  expect((await read(agent.read, near.project)).json().rollups).toMatchObject({
    [near.count]: { status: 'ready', value: 2, aggregation: 'count' },
    [near.sum]: { status: 'ready', value: SECRET, targetFieldId: near.hours },
  });

  // Members of one Space need not be members of the other.
  const far = await seedProjects(place, agent.space, agent.hidden);
  await calculateSpace(agent.space);
  for (const key of [agent.read, agent.everywhere]) {
    const response = await read(key, far.project);
    expect(response.json().rollups).toEqual({});
    expect(response.body).not.toContain(String(SECRET));
  }
});

it('keeps settings that this version does not know', async () => {
  const agent = await seedAgent(app, '127.34');
  const place = { workspaceId: agent.workspaceId, userId: agent.userId };
  const { projects, project, count } = await seedProjects(place, agent.space);
  await updateNode({
    ...place,
    nodeId: projects,
    updater: (attributes) => {
      if (attributes.type !== 'database') return null;
      const field = (attributes as DatabaseAttributes).fields[count]!;
      if (field.type === 'rollup') field.aggregation = 'median';
      return attributes;
    },
  });
  const response = await agent.read('GET', project);
  expect(response.statusCode).toBe(200);
  expect(response.json().rollups).not.toHaveProperty(count);
});

const seedSpace = async () => {
  const account = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const user = await createUser({
    account,
    workspaceId: workspace.id,
    role: 'owner',
  });
  const place = { workspaceId: workspace.id, userId: user.id };
  const rootId = await createSpaceNode(place);
  const seeded = await seedProjects(place, rootId);
  const setField = (nodeId: string, id: string, value: FieldValue | null) =>
    updateNode({
      ...place,
      nodeId,
      updater: (attributes) => {
        if (attributes.type !== 'record') return null;
        const fields: Record<string, FieldValue> = attributes.fields;
        if (value) fields[id] = value;
        else delete fields[id];
        return attributes;
      },
    });
  const read = async () => {
    const row = await database
      .selectFrom('record_results')
      .select(['data', 'revision'])
      .where('record_id', '=', seeded.project)
      .executeTakeFirst();
    return {
      count: row?.data[seeded.count]?.[1],
      sum: row?.data[seeded.sum]?.[1],
      revision: row?.revision,
    };
  };
  const calculated = async () => {
    expect(await calculateSpace(rootId)).toBe(true);
    return read();
  };
  const context = {
    id: workspace.id,
    user: { id: user.id, role: 'owner', accountId: account.id, groupRoles: {} },
  } as unknown as WorkspaceContext;
  return {
    ...seeded,
    account,
    context,
    user,
    place,
    rootId,
    setField,
    read,
    calculated,
  };
};

it('follows every change that a result depends on', async () => {
  const space = await seedSpace();
  expect(await findChangedSpaces()).toContain(space.rootId);
  expect(await space.calculated()).toMatchObject({ count: 2, sum: SECRET });
  expect(await findChangedSpaces()).not.toContain(space.rootId);

  const third = await space.addTask(10);
  const relate = (...value: string[]) =>
    space.setField(space.project, space.relation, {
      type: 'string_array',
      value,
    });
  await relate(space.first, third);
  expect(await findChangedSpaces()).toContain(space.rootId);
  expect(await space.calculated()).toMatchObject({
    count: 2,
    sum: SECRET + 9,
  });
  await space.setField(space.first, space.hours, null);
  expect(await space.calculated()).toMatchObject({ count: 2, sum: 10 });
  await relate(third);
  expect(await space.calculated()).toMatchObject({ count: 1, sum: 10 });

  // There is no queue to clean up after it.
  const job = vi.spyOn(jobService, 'addJob').mockResolvedValue();
  const deletion = await deleteNodeFromMutation(space.context, {
    nodeId: third,
    rootId: space.rootId,
    deletedAt: new Date().toISOString(),
  });
  job.mockRestore();
  expect(deletion).toBe(MutationStatus.OK);
  expect(await space.calculated()).toMatchObject({ count: 0, sum: 0 });

  // The column stops being a number, and becomes one again.
  await relate(space.first);
  await space.setField(space.first, space.hours, { type: 'number', value: 3 });
  const setType = (type: 'text' | 'number') =>
    updateNode({
      ...space.place,
      nodeId: space.tasks,
      updater: (attributes) => {
        if (attributes.type !== 'database') return null;
        (attributes as DatabaseAttributes).fields[space.hours]!.type = type;
        return attributes;
      },
    });
  await setType('text');
  expect(await space.calculated()).toMatchObject({ count: 1, sum: undefined });
  await setType('number');
  expect(await space.calculated()).toMatchObject({ count: 1, sum: 3 });
});

it('does not write or send a result that stays the same', async () => {
  const space = await seedSpace();
  const { revision } = await space.calculated();
  await space.addTask(99);
  expect((await space.calculated()).revision).toBe(revision);
});

it('misses no change that commits after a later one', async () => {
  const space = await seedSpace();
  await space.calculated();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let written = () => {};
  const isWritten = new Promise<void>((resolve) => (written = resolve));
  // Takes a revision, and commits only after a later one is saved.
  const slow = database.transaction().execute(async (tx) => {
    const update = await tx
      .insertInto('node_updates')
      .columns([
        'id',
        'node_id',
        'root_id',
        'workspace_id',
        'data',
        'created_at',
        'created_by',
      ])
      .expression((eb) =>
        eb
          .selectFrom('node_updates')
          .select([
            eb.val(generateId(IdType.Update)).as('id'),
            'node_id',
            'root_id',
            'workspace_id',
            'data',
            'created_at',
            'created_by',
          ])
          .where('node_id', '=', space.first)
          .limit(1)
      )
      .returning('revision')
      .executeTakeFirstOrThrow();
    await tx
      .updateTable('nodes')
      .set({
        attributes: JSON.stringify({
          type: 'record',
          parentId: space.tasks,
          databaseId: space.tasks,
          name: 'Made up',
          fields: { [space.hours]: { type: 'number', value: 40 } },
        }),
        revision: update.revision,
      })
      .where('id', '=', space.first)
      .execute();
    written();
    await held;
  });
  await isWritten;
  await space.addTask(5);
  const calculation = space.calculated();
  await new Promise((resolve) => setTimeout(resolve, 100));
  release();
  await slow;
  expect(await calculation).toMatchObject({ count: 2, sum: 41 });
});

it('lets one server at a time calculate a space', async () => {
  const space = await seedSpace();
  const taken = await Promise.all(
    Array.from({ length: 4 }, () => calculateSpace(space.rootId))
  );
  expect(taken).toContain(true);
  expect(await space.read()).toMatchObject({ count: 2, sum: SECRET });
  const rows = await database
    .selectFrom('record_results')
    .select('record_id')
    .where('root_id', '=', space.rootId)
    .execute();
  expect(rows).toHaveLength(1);
});

it('sends a device the results first, and then how far they go', async () => {
  const space = await seedSpace();
  await space.calculated();
  const stream = (cursor: string, workspaceId = space.place.workspaceId) =>
    new RecordResultsSynchronizer(
      'results',
      {
        userId: space.user.id,
        workspaceId,
        accountId: space.account.id,
        deviceId: 'device',
      } as never,
      { type: 'record.results', rootId: space.rootId },
      cursor
    ).fetchData();
  const output = await stream('0');
  expect(output!.items.map(({ data }) => data.type)).toEqual([
    'result',
    'progress',
  ]);
  expect(output!.items[0]!.data).toMatchObject({ recordId: space.project });
  expect(await stream(output!.items.at(-1)!.cursor)).toBeNull();
  expect(await stream('0', 'another')).toBeNull();
});

it('follows databases that move to another Space', async () => {
  const space = await seedSpace();
  await space.calculated();
  const to = await createSpaceNode(space.place);
  const headers = buildAuthHeader(
    (await createDevice({ accountId: space.account.id })).token
  );
  const move = async (nodeId: string) => {
    const candidate = {
      nodeId,
      originalParentId: space.rootId,
      parentId: to,
    };
    const send = async (phase: string, payload: object) => {
      const response = await app.inject({
        method: 'POST',
        url: `/client/v1/workspaces/${space.place.workspaceId}/space-moves/${phase}`,
        headers,
        payload,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const { approval } = await send('preview', candidate);
    await send('apply', { candidate, shares: 'keep', approval });
  };
  const settle = async () => {
    await calculateSpace(to);
    await calculateSpace(space.rootId);
    return space.read();
  };

  // Members of the one Space need not be members of the other.
  await move(space.taskPage);
  expect(await settle()).toMatchObject({ count: undefined, sum: undefined });
  await move(space.projectPage);
  expect(await settle()).toMatchObject({ count: 2, sum: SECRET });
  const left = await database
    .selectFrom('result_progress')
    .select('root_id')
    .where('root_id', '=', space.rootId)
    .execute();
  expect(left).toEqual([]);
});

it('keeps the results of rows that are archived, and of those that read them', async () => {
  const space = await seedSpace();
  const before = await space.calculated();
  expect(before).toMatchObject({ count: 2, sum: SECRET });
  const headers = buildAuthHeader(
    (await createDevice({ accountId: space.account.id })).token
  );
  const set = async (nodeId: string, archived: boolean) => {
    await archive(space.place.workspaceId, headers, nodeId, archived);
    // Nothing is written, so no device has to hear of it.
    expect(await space.calculated()).toEqual(before);
  };
  // The rows that are read, by their database or the page above it, and then
  // the rows that read them.
  for (const nodeId of [space.tasks, space.taskPage, space.projectPage]) {
    await set(nodeId, true);
    await set(nodeId, false);
  }

  // A change that was made offline still arrives, and still counts.
  await set(space.taskPage, true);
  await space.setField(space.first, space.hours, { type: 'number', value: 4 });
  expect(await space.calculated()).toMatchObject({ count: 2, sum: 5 });
});

it('goes on counting after its migration was rolled back and applied again', async () => {
  const done = new Error('Nothing of this is kept.');
  await expect(
    database.transaction().execute(async (tx) => {
      const save = async () => {
        const { rows } = await sql<{ revision: string }>`
          INSERT INTO record_results (record_id, root_id, workspace_id, data)
          VALUES (${generateId(IdType.Record)}, 'root', 'workspace', '{}')
          RETURNING revision
        `.execute(tx);
        return BigInt(rows[0]!.revision);
      };
      const sent = await save();
      await createRecordResults.down!(tx);
      await createRecordResults.up(tx);
      // A device asks for what is higher than the last one it was sent.
      expect(await save()).toBeGreaterThan(sent);
      throw done;
    })
  ).rejects.toBe(done);
});
