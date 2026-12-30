import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import {
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  readFieldCell,
  type ConvertibleField,
  type DatabaseAttributes,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type FieldChangePreview,
  type FieldChangeStatus,
  type FieldValue,
  type NodeAttributes,
  type RecordAttributes,
} from '@colanode/core';
import { encodeState, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { initRedis, redis } from '@colanode/server/data/redis';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  runFieldChange,
  type FieldChangeJob,
} from '@colanode/server/lib/field-changes';
import { createNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';
import { NodeUpdatesSynchronizer } from '@colanode/server/synchronizers/node-updates';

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
let jobs: FieldChangeJob[] = [];

beforeAll(async () => {
  if (!redis.isOpen) await initRedis();
  vi.spyOn(jobService, 'addJob').mockImplementation(async (job) => {
    if (job.type === 'field.change') jobs.push(job);
  });
  await app.ready();
});
beforeEach(() => {
  jobs = [];
});
afterAll(() => app.close());

/** Runs the queued slices, with something else going on before each. */
const runJobs = async (between?: () => Promise<void>) => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    await between?.();
    await runFieldChange(job);
  }
};

const text = (value: string): FieldValue => ({ type: 'text', value });
const number = (value: number): FieldValue => ({ type: 'number', value });

const setUp = async (options?: {
  rows?: (string | null)[];
  views?: Partial<DatabaseViewAttributes>[];
  locked?: boolean;
}) => {
  const account = await createAccount();
  const otherAccount = await createAccount();
  const workspace = await createWorkspace({ createdBy: account.id });
  const scope = { workspaceId: workspace.id };
  const owner = await createUser({ ...scope, account, role: 'owner' });
  const other = await createUser({
    ...scope,
    account: otherAccount,
    role: 'collaborator',
  });
  const device = await createDevice({ accountId: account.id });
  const otherDevice = await createDevice({ accountId: otherAccount.id });

  const add = async (
    type: IdType,
    rootId: string | null,
    attributes: NodeAttributes
  ) => {
    const nodeId = generateId(type);
    const created = await createNode({
      ...scope,
      userId: owner.id,
      nodeId,
      rootId: rootId ?? nodeId,
      attributes,
    });
    expect(created).toBe(true);
    return nodeId;
  };
  const spaceId = await add(IdType.Space, null, {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: { [owner.id]: 'admin', [other.id]: 'collaborator' },
  });
  const field: FieldAttributes = {
    id: generateId(IdType.Field),
    type: 'text',
    name: 'Price',
    index: 'a0',
  };
  const databaseId = await add(IdType.Database, spaceId, {
    type: 'database',
    name: 'Orders',
    parentId: spaceId,
    fields: { [field.id]: field },
    ...(options?.locked && { locked: true }),
  });
  const viewIds: string[] = [];
  for (const view of options?.views ?? [])
    viewIds.push(
      await add(IdType.DatabaseView, spaceId, {
        type: 'database_view',
        parentId: databaseId,
        layout: 'table',
        name: 'View',
        index: 'a0',
        ...JSON.parse(JSON.stringify(view).replaceAll('FIELD', field.id)),
      })
    );
  const recordIds: string[] = [];
  for (const [at, value] of (options?.rows ?? []).entries())
    recordIds.push(
      await add(IdType.Record, spaceId, {
        type: 'record',
        name: `Row ${at + 1}`,
        parentId: databaseId,
        databaseId,
        fields: value === null ? {} : { [field.id]: text(value) },
      })
    );

  const post = async <T>(
    action: string,
    payload: object,
    token = device.token
  ) => {
    const response = await app.inject({
      method: 'POST',
      url: `/client/v1/workspaces/${workspace.id}/${action}`,
      headers: buildAuthHeader(token),
      payload,
    });
    return { status: response.statusCode, body: response.json() as T };
  };
  const send = async (mutation: object, token?: string) => {
    const { body } = await post<{ results: { status: number }[] }>(
      'mutations',
      { mutations: [mutation] },
      token
    );
    return body.results[0]!.status;
  };
  const read = async <T extends NodeAttributes>(id: string) => {
    const row = await database
      .selectFrom('nodes')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const doc = new YDoc();
    for (const { data } of await database
      .selectFrom('node_updates')
      .select('data')
      .where('node_id', '=', id)
      .execute())
      doc.applyUpdate(data);
    // What devices build from the updates and what the server answers with.
    expect(doc.getObject()).toEqual(row.attributes);
    return row.attributes as unknown as T;
  };
  const change = async (type: string, fieldId: string) => {
    const { status, body } = await post('field-changes/start', {
      databaseId,
      fieldId,
      type,
    });
    expect(status, JSON.stringify(body)).toBe(200);
  };
  const status = async () =>
    (await post<FieldChangeStatus>('field-changes/status', { databaseId }))
      .body;
  const currentField = async () => {
    const { fields } = await read<DatabaseAttributes>(databaseId);
    const all = Object.values(fields);
    expect(all).toHaveLength(1);
    return all[0] as ConvertibleField;
  };
  const cells = async () => {
    const current = await currentField();
    return Promise.all(
      recordIds.map(async (id) => {
        const { fields } = await read<RecordAttributes>(id);
        const cell = readFieldCell(fields, current);
        return cell.original === null ? cell.text : `(${cell.original})`;
      })
    );
  };

  /** A device: it applies what the server sends in order, and may lag. */
  const openDevice = (token = device.token, userId = owner.id) => {
    const docs = new Map<string, YDoc>();
    let cursor = '0';
    const sync = async (onUpdate?: () => void) => {
      for (;;) {
        const output = await new NodeUpdatesSynchronizer(
          'n',
          {
            userId,
            workspaceId: workspace.id,
            accountId: account.id,
            deviceId: device.device.id,
          },
          { type: 'node.updates', rootId: spaceId },
          cursor
        ).fetchData();
        if (!output?.items.length) return;
        for (const item of output.items) {
          const doc = docs.get(item.data.nodeId) ?? new YDoc();
          doc.applyUpdate(item.data.data);
          docs.set(item.data.nodeId, doc);
          cursor = item.cursor;
          onUpdate?.();
        }
      }
    };
    const get = <T>(id: string) => docs.get(id)?.getObject<T>();
    /** Makes an edit now. The answer sends it, whenever that is. */
    const edit = <T extends NodeAttributes>(
      id: string,
      update: (attributes: T) => T
    ) => {
      const doc = docs.get(id)!;
      const attributes = doc.getObject<T>();
      const data = doc.update(
        getNodeModel(attributes.type).attributesSchema,
        update(structuredClone(attributes))
      )!;
      const createdAt = new Date().toISOString();
      return () =>
        send(
          {
            id: generateId(IdType.Mutation),
            createdAt,
            type: 'node.update',
            data: {
              nodeId: id,
              updateId: generateId(IdType.Update),
              createdAt,
              data: encodeState(data),
            },
          },
          token
        );
    };
    const setCell = (id: string, fieldId: string, value: FieldValue | null) =>
      edit<RecordAttributes>(id, (record) => {
        if (value) record.fields[fieldId] = value;
        else delete record.fields[fieldId];
        return record;
      });
    return { sync, get, edit, setCell };
  };

  return {
    workspace,
    owner,
    otherDevice,
    other,
    spaceId,
    databaseId,
    field,
    viewIds,
    recordIds,
    add,
    post,
    send,
    read,
    change,
    status,
    currentField,
    cells,
    openDevice,
  };
};

it('says what a change would do and leaves everything as it was', async () => {
  const t = await setUp({
    rows: ['12', '1234 yen', null, '7'],
    views: [
      {
        name: 'Cheap',
        filters: {
          f: {
            id: 'f',
            type: 'field',
            fieldId: 'FIELD',
            operator: 'contains',
            value: '1',
          },
        },
      },
      { name: 'Plain' },
    ],
  });
  const before = await t.read(t.databaseId);
  const { status, body } = await t.post<FieldChangePreview>(
    'field-changes/preview',
    { databaseId: t.databaseId, fieldId: t.field.id, type: 'number' }
  );
  expect(status).toBe(200);
  expect(body).toEqual({
    total: 4,
    empty: 1,
    converted: 2,
    unconverted: 1,
    samples: [{ name: 'Row 2', text: '1234 yen' }],
    options: { added: 0, total: 0, max: 500 },
    views: [{ id: t.viewIds[0], name: 'Cheap', lost: ['filter'] }],
    rollups: [],
    formulas: [],
    notionSync: false,
  });
  expect(await t.read(t.databaseId)).toEqual(before);
});

it('changes the column, its views and every row, and changes them back', async () => {
  const t = await setUp({
    rows: ['12', '1234 yen', null, '7.0'],
    views: [
      {
        fields: { FIELD: { id: 'FIELD', width: 90, display: false } },
        sorts: { s: { id: 's', fieldId: 'FIELD', direction: 'asc' } },
      } as never,
    ],
  });
  const before = {
    database: await t.read(t.databaseId),
    view: await t.read(t.viewIds[0]!),
  };
  const rows = () =>
    database
      .selectFrom('nodes')
      .select(['id', 'updated_at', 'updated_by'])
      .where('parent_id', '=', t.databaseId)
      .where('type', '=', 'record')
      .orderBy('id')
      .execute();
  const edited = await rows();

  await t.change('number', t.field.id);
  await runJobs();
  expect(await t.status()).toMatchObject({
    phase: 'done',
    processed: 4,
    total: 4,
    unconverted: 1,
  });
  expect(await t.cells()).toEqual(['12', '(1234 yen)', null, '7']);
  const field = await t.currentField();
  expect(field).toMatchObject({ type: 'number', name: 'Price', index: 'a0' });
  const view = await t.read<DatabaseViewAttributes>(t.viewIds[0]!);
  expect(view.fields).toEqual({
    [field.id]: { id: field.id, width: 90, display: false },
  });
  expect(view.sorts!.s!.fieldId).toBe(field.id);
  // Nobody edited the rows, so none of them says so.
  expect(await rows()).toEqual(edited);

  await t.change('text', field.id);
  await runJobs();
  expect(await t.cells()).toEqual(['12', '1234 yen', null, '7.0']);
  expect((await t.currentField()).id).toBe(t.field.id);
  expect(await t.read(t.viewIds[0]!)).toEqual(before.view);
  const { fields: _, ...database_ } = before.database as DatabaseAttributes;
  expect(await t.read(t.databaseId)).toMatchObject(database_);
});

it('shows a device each value no later than the new column', async () => {
  const t = await setUp({ rows: ['1', '2', '3'] });
  const device = t.openDevice();
  await device.sync();
  await t.change('number', t.field.id);
  await runJobs();
  let seen = 0;
  await device.sync(() => {
    const { fields } = device.get<DatabaseAttributes>(t.databaseId)!;
    const field = Object.values(fields)[0]!;
    if (field.type !== 'number') return;
    seen += 1;
    expect(
      t.recordIds.map(
        (id) => device.get<RecordAttributes>(id)!.fields[field.id]?.value
      )
    ).toEqual([1, 2, 3]);
  });
  expect(seen).toBeGreaterThan(0);
});

it('takes in edits two people make while it runs', async () => {
  const t = await setUp({ rows: ['1', '2', '3', '4'] });
  const [first, second] = [t.openDevice(), t.openDevice()];
  await first.sync();
  await second.sync();
  await t.change('number', t.field.id);

  // Stop between writing the rows and switching the column.
  const publish = vi.spyOn(eventBus, 'publish');
  let added = '';
  const edits = async () => {
    publish.mockRestore();
    await first.setCell(t.recordIds[0]!, t.field.id, text('10'))();
    await second.setCell(t.recordIds[1]!, t.field.id, text('n/a'))();
    await second.setCell(t.recordIds[2]!, t.field.id, null)();
    added = generateId(IdType.Record);
    await t.send(
      buildCreateNodeMutation({
        nodeId: added,
        attributes: {
          type: 'record',
          name: 'Added',
          parentId: t.databaseId,
          databaseId: t.databaseId,
          fields: { [t.field.id]: text('5') },
        },
      })
    );
  };
  let done: Promise<void> | undefined;
  publish.mockImplementation(() => {
    done ??= edits();
  });
  const [job] = jobs.splice(0);
  await runFieldChange(job!);
  await done;
  await runJobs();
  expect((await t.status()).phase).toBe('done');
  t.recordIds.push(added);
  expect(await t.cells()).toEqual(['10', '(n/a)', null, '4', '5']);

  for (const device of [first, second]) {
    await device.sync();
    for (const id of t.recordIds)
      expect(device.get(id)).toEqual(await t.read(id));
  }
});

it('carries what an offline device wrote under the old column', async () => {
  const t = await setUp({
    rows: ['1', '2', '3', '4'],
    views: [{ name: 'Saved' }],
  });
  const offline = t.openDevice();
  await offline.sync();
  const waiting = [
    offline.setCell(t.recordIds[0]!, t.field.id, text('100')),
    offline.setCell(t.recordIds[1]!, t.field.id, text('later')),
    offline.setCell(t.recordIds[2]!, t.field.id, null),
    offline.setCell(t.recordIds[3]!, t.field.id, text('400')),
    offline.edit<DatabaseViewAttributes>(t.viewIds[0]!, (view) => ({
      ...view,
      sorts: { s: { id: 's', fieldId: t.field.id, direction: 'desc' } },
    })),
    offline.edit<DatabaseAttributes>(t.databaseId, (node) => ({
      ...node,
      fields: { [t.field.id]: { ...t.field, name: 'Cost' } },
    })),
  ];

  await t.change('number', t.field.id);
  await runJobs();
  const field = await t.currentField();
  const online = t.openDevice();
  await online.sync();
  await online.setCell(t.recordIds[3]!, field.id, number(44))();

  for (const send of waiting) expect(await send()).toBe(MutationStatus.OK);
  expect(await t.cells()).toEqual(['100', '(later)', null, '44']);
  // The old column does not come back beside the new one.
  expect((await t.currentField()).id).toBe(field.id);
  const view = await t.read<DatabaseViewAttributes>(t.viewIds[0]!);
  expect(view.sorts!.s!.fieldId).toBe(field.id);

  await offline.sync();
  for (const id of [...t.recordIds, t.databaseId, ...t.viewIds])
    expect(offline.get(id)).toEqual(await t.read(id));

  // A version that does not know the old value empties the new one only.
  await online.sync();
  expect(await online.setCell(t.recordIds[0]!, field.id, null)()).toBe(
    MutationStatus.OK
  );
  expect((await t.read<RecordAttributes>(t.recordIds[0]!)).fields).toEqual({});

  // A row made offline, and one by a version that has not reloaded.
  const late = generateId(IdType.Record);
  expect(
    await t.send(
      buildCreateNodeMutation({
        nodeId: late,
        attributes: {
          type: 'record',
          name: 'Late',
          parentId: t.databaseId,
          databaseId: t.databaseId,
          fields: { [t.field.id]: text('8') },
        },
      })
    )
  ).toBe(MutationStatus.CREATED);
  expect((await t.read<RecordAttributes>(late)).fields[field.id]).toEqual(
    number(8)
  );
});

it('keeps the history of a column when an older version edits it', async () => {
  const t = await setUp({ rows: ['x'] });
  await t.change('number', t.field.id);
  await runJobs();
  const field = await t.currentField();
  const old = t.openDevice();
  await old.sync();
  const { previous: _, ...known } = field;
  await old.edit<DatabaseAttributes>(t.databaseId, (node) => ({
    ...node,
    fields: { [field.id]: { ...known, name: 'Cost' } as FieldAttributes },
  }))();
  expect(await t.currentField()).toEqual({ ...field, name: 'Cost' });
  expect(await t.cells()).toEqual(['(x)']);
});

it('goes on after the server stopped, and nobody saw half a change', async () => {
  const t = await setUp({ rows: ['1', '2', '3'] });
  const before = await t.read(t.databaseId);
  await t.change('number', t.field.id);
  // The server is gone before the slice could say how far it came.
  const saved = await redis.get(`field-change:${t.databaseId}`);
  const [job] = jobs.splice(0);
  const set = vi
    .spyOn(redis, 'set')
    .mockRejectedValueOnce(new Error('The server stopped'));
  const exists = vi.spyOn(redis, 'exists');
  exists.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  await expect(runFieldChange(job!)).rejects.toThrow('The server stopped');
  set.mockRestore();
  exists.mockRestore();
  expect(await t.read(t.databaseId)).toEqual(before);
  expect(await t.cells()).toEqual(['1', '2', '3']);

  // Nothing is queued any more. Whoever looks at it starts it again.
  const state = JSON.parse(saved as string);
  await redis.set(
    `field-change:${t.databaseId}`,
    JSON.stringify({ ...state, beat: Date.now() - 60_000 })
  );
  expect((await t.status()).phase).toBe('running');
  expect(jobs).toHaveLength(1);
  // The job from before the stop has nothing left to do.
  await runFieldChange(job!);
  await runJobs();
  expect((await t.status()).phase).toBe('done');
  expect(await t.cells()).toEqual(['1', '2', '3']);
  expect((await t.currentField()).type).toBe('number');
});

it('can be stopped, and started again', async () => {
  const t = await setUp({ rows: ['1', 'x'] });
  await t.change('number', t.field.id);
  const again = await t.post('field-changes/start', {
    databaseId: t.databaseId,
    fieldId: t.field.id,
    type: 'date',
  });
  expect(again.status).toBe(409);
  await t.post('field-changes/cancel', { databaseId: t.databaseId });
  await runJobs();
  expect((await t.status()).phase).toBe('cancelled');
  expect((await t.currentField()).type).toBe('text');

  await t.change('number', t.field.id);
  await runJobs();
  expect(await t.cells()).toEqual(['1', '(x)']);
});

it('points columns of other databases at the new one', async () => {
  const t = await setUp({ rows: ['1'] });
  const rollup = {
    id: generateId(IdType.Field),
    type: 'rollup' as const,
    name: 'Total',
    index: 'a0',
    targetFieldId: t.field.id,
  };
  const other = await t.add(IdType.Database, t.spaceId, {
    type: 'database',
    name: 'Customers',
    parentId: t.spaceId,
    fields: { [rollup.id]: rollup },
  });
  const { body } = await t.post<FieldChangePreview>('field-changes/preview', {
    databaseId: t.databaseId,
    fieldId: t.field.id,
    type: 'url',
  });
  expect(body.rollups).toEqual(['Total']);
  await t.change('number', t.field.id);
  await runJobs();
  const field = await t.currentField();
  expect((await t.read<DatabaseAttributes>(other)).fields[rollup.id]).toEqual({
    ...rollup,
    targetFieldId: field.id,
  });
});

it('refuses people who cannot change columns, and columns that cannot be', async () => {
  const t = await setUp({ rows: ['1'] });
  const input = {
    databaseId: t.databaseId,
    fieldId: t.field.id,
    type: 'number',
  };
  for (const action of ['preview', 'start'])
    expect(
      (await t.post(`field-changes/${action}`, input, t.otherDevice.token))
        .status
    ).toBe(403);
  for (const action of ['status', 'cancel'])
    expect(
      (
        await t.post(
          `field-changes/${action}`,
          { databaseId: t.databaseId },
          t.otherDevice.token
        )
      ).status
    ).toBe(403);
  expect(
    (await t.post('field-changes/start', { ...input, type: 'text' })).status
  ).toBe(409);
  expect(
    (
      await t.post('field-changes/start', {
        ...input,
        fieldId: generateId(IdType.Field),
      })
    ).status
  ).toBe(409);
  const locked = await setUp({ rows: ['1'], locked: true });
  expect(
    (
      await locked.post('field-changes/start', {
        ...input,
        databaseId: locked.databaseId,
        fieldId: locked.field.id,
      })
    ).status
  ).toBe(409);
});

it('stops when the person loses the right to it before the switch', async () => {
  const t = await setUp({ rows: ['1'] });
  await t.change('number', t.field.id);
  await database
    .updateTable('users')
    .set({ role: 'none' })
    .where('id', '=', t.owner.id)
    .execute();
  await runJobs();
  expect(
    JSON.parse((await redis.get(`field-change:${t.databaseId}`)) as string)
      .phase
  ).toBe('failed');
  expect((await t.currentField()).type).toBe('text');
});

it('refuses to make more options than a select can show', async () => {
  const t = await setUp({
    rows: Array.from({ length: 11 }, (_, row) =>
      Array.from({ length: 50 }, (_, at) => `o${row * 50 + at}`).join(',')
    ),
  });
  await t.change('multi_select', t.field.id);
  await runJobs();
  expect(await t.status()).toMatchObject({
    phase: 'failed',
    message: 'This would make more than 500 options.',
  });
  expect((await t.currentField()).type).toBe('text');
});

it('keeps a rollup in step with the type of the column it reads', async () => {
  const { calculateSpace } =
    await import('@colanode/server/lib/record-results');
  const t = await setUp({ rows: ['12', '1,234 yen', '7'] });
  await t.change('number', t.field.id);
  await runJobs();
  const target = await t.currentField();
  const link = generateId(IdType.Field),
    sum = generateId(IdType.Field);
  const projects = await t.add(IdType.Database, t.spaceId, {
    type: 'database',
    name: 'Projects',
    parentId: t.spaceId,
    fields: {
      [link]: {
        id: link,
        type: 'relation',
        name: 'Rows',
        index: 'a0',
        databaseId: t.databaseId,
      },
      [sum]: {
        id: sum,
        type: 'rollup',
        name: 'Total',
        index: 'a1',
        relationFieldId: link,
        targetFieldId: target.id,
        aggregation: 'sum',
      },
    },
  });
  const project = await t.add(IdType.Record, t.spaceId, {
    type: 'record',
    name: 'P',
    parentId: projects,
    databaseId: projects,
    fields: { [link]: { type: 'string_array', value: t.recordIds } },
  });
  const total = async () => {
    expect(await calculateSpace(t.spaceId)).toBe(true);
    const row = await database
      .selectFrom('record_results')
      .selectAll()
      .where('record_id', '=', project)
      .executeTakeFirst();
    return (row?.data as Record<string, [string, number]> | undefined)?.[
      sum
    ]?.[1];
  };
  const reads = async () =>
    (
      (await t.read<DatabaseAttributes>(projects)).fields[sum] as {
        targetFieldId: string;
      }
    ).targetFieldId;
  expect(await total()).toBe(19);

  const { body } = await t.post<FieldChangePreview>('field-changes/preview', {
    databaseId: t.databaseId,
    fieldId: target.id,
    type: 'text',
  });
  expect(body.rollups).toEqual(['Total']);
  await t.change('text', target.id);
  await runJobs();
  expect(await reads()).toBe(t.field.id);
  expect(await total()).toBeUndefined();

  await t.change('number', t.field.id);
  await runJobs();
  expect(await reads()).toBe(target.id);
  expect(await total()).toBe(19);
  // The relation column itself is no convertible one.
  const refused = await t.post('field-changes/start', {
    databaseId: projects,
    fieldId: sum,
    type: 'number',
  });
  expect(refused.status).toBe(409);
});

it('keeps formulas in step with the type of the column they read', async () => {
  const { calculateSpace } =
    await import('@colanode/server/lib/record-results');
  const t = await setUp({ rows: ['12', '30 yen', null] });
  const price = t.field.id;
  const double = generateId(IdType.Field);
  const next = generateId(IdType.Field);
  const formula = (id: string, expression: string): FieldAttributes => ({
    id,
    type: 'rollup',
    name: id === double ? 'Double' : 'Next',
    index: 'b0',
    expression,
    resultType: 'number',
  });
  const device = t.openDevice();
  await device.sync();
  const addFormulas = device.edit<DatabaseAttributes>(t.databaseId, (node) => ({
    ...node,
    fields: {
      ...node.fields,
      [double]: formula(double, `[${price}] * 2`),
      [next]: formula(next, `[${double}] + 1`),
    },
  }));
  expect(await addFormulas()).toBe(MutationStatus.OK);
  const readFields = async () =>
    (await t.read<DatabaseAttributes>(t.databaseId)).fields;
  const expressionOf = async (id: string) =>
    ((await readFields())[id] as { expression: string }).expression;
  const results = async (id: string) => {
    expect(await calculateSpace(t.spaceId)).toBe(true);
    const rows = await database
      .selectFrom('record_results')
      .select(['record_id', 'data'])
      .where('record_id', 'in', t.recordIds)
      .execute();
    return t.recordIds.map(
      (record) => rows.find((row) => row.record_id === record)?.data[id]?.[1]
    );
  };
  const wrong = { error: 'type' };
  const left = { error: 'unconverted' };
  expect(await results(double)).toEqual([wrong, wrong, 0]);

  const { body } = await t.post<FieldChangePreview>('field-changes/preview', {
    databaseId: t.databaseId,
    fieldId: price,
    type: 'number',
  });
  expect(body.rollups).toEqual([]);
  expect(body.formulas).toEqual([
    { name: 'Double', errors: 1, changed: 1, stops: false },
    { name: 'Next', errors: 1, changed: 1, stops: false },
  ]);

  await t.change('number', price);
  await runJobs();
  const amount = Object.values(await readFields()).find(
    ({ type }) => type === 'number'
  )!.id;
  expect(await expressionOf(double)).toBe(`[${amount}] * 2`);
  expect(await expressionOf(next)).toBe(`[${double}] + 1`);
  expect(await results(double)).toEqual([24, left, 0]);
  expect(await results(next)).toEqual([25, left, 1]);

  // A formula from a device that has not heard of the change yet.
  const third = generateId(IdType.Field);
  const late = device.edit<DatabaseAttributes>(t.databaseId, (node) => ({
    ...node,
    fields: { ...node.fields, [third]: formula(third, `[${price}] * 3`) },
  }));
  expect(await late()).toBe(MutationStatus.OK);
  expect(await expressionOf(third)).toBe(`[${amount}] * 3`);
  expect(await results(third)).toEqual([36, left, 0]);

  // A value entered over what was left counts at once.
  await device.sync();
  await device.setCell(t.recordIds[1]!, amount, number(30))();
  expect(await results(double)).toEqual([24, 60, 0]);
  await device.sync();
  await device.setCell(t.recordIds[1]!, amount, null)();
  expect(await results(double)).toEqual([24, left, 0]);

  await t.change('text', amount);
  await runJobs();
  expect(await expressionOf(double)).toBe(`[${price}] * 2`);
  expect(await results(double)).toEqual([wrong, wrong, 0]);
  await t.change('number', price);
  await runJobs();
  expect(await expressionOf(double)).toBe(`[${amount}] * 2`);
  expect(await results(double)).toEqual([24, left, 0]);

  const refused = await t.post('field-changes/start', {
    databaseId: t.databaseId,
    fieldId: double,
    type: 'text',
  });
  expect(refused.status).toBe(409);
});

it('names a formula that loses the rollup it reads', async () => {
  const t = await setUp({ rows: ['12'] });
  await t.change('number', t.field.id);
  await runJobs();
  const target = await t.currentField();
  const [link, sum, share] = [1, 2, 3].map(() => generateId(IdType.Field));
  await t.add(IdType.Database, t.spaceId, {
    type: 'database',
    name: 'Projects',
    parentId: t.spaceId,
    fields: Object.fromEntries(
      [
        { id: link, type: 'relation', name: 'R', databaseId: t.databaseId },
        {
          id: sum,
          type: 'rollup',
          name: 'Total',
          relationFieldId: link,
          targetFieldId: target.id,
          aggregation: 'sum',
        },
        {
          id: share,
          type: 'rollup',
          name: 'Share',
          expression: `[${sum}] / 2`,
          resultType: 'number',
        },
      ].map((field) => [field.id, { ...field, index: 'a0' } as FieldAttributes])
    ),
  });
  const { body } = await t.post<FieldChangePreview>('field-changes/preview', {
    databaseId: t.databaseId,
    fieldId: target.id,
    type: 'text',
  });
  expect(body.rollups).toEqual(['Total']);
  expect(body.formulas).toEqual([
    { name: 'Share', errors: 0, changed: 0, stops: true },
  ]);
});
