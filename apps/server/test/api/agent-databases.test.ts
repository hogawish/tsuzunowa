import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import type {
  DatabaseAttributes,
  DatabaseViewAttributes,
  RecordAttributes,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import * as nodeLibrary from '@colanode/server/lib/nodes';
import { updateNode } from '@colanode/server/lib/nodes';

import { seedAgent } from '../helpers/agent';
import { buildTestApp } from '../helpers/app';

const app = buildTestApp();
afterAll(() => app.close());

let agent: Awaited<ReturnType<typeof seedAgent>>;
beforeAll(async () => {
  agent = await seedAgent(app, '127.22');
});

const attributes = async <Attributes>(id: string) =>
  (
    await database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).attributes as unknown as Attributes;
const count = async () =>
  Number(
    (
      await database
        .selectFrom('nodes')
        .select((eb) => eb.fn.countAll().as('count'))
        .where('workspace_id', '=', agent.workspaceId)
        .executeTakeFirstOrThrow()
    ).count
  );

const fields = [
  { type: 'text', name: 'Note' },
  { type: 'number', name: 'Hours' },
  { type: 'boolean', name: 'Paid' },
  { type: 'date', name: 'Due' },
  { type: 'url', name: 'Site' },
  { type: 'email', name: 'Mail' },
  { type: 'phone', name: 'Phone' },
  {
    type: 'select',
    name: 'Status',
    options: ['Open', { name: 'Closed', color: 'red' }],
  },
  { type: 'multi_select', name: 'Tags', options: ['A', 'B'] },
];
const create = async (body: object = {}) => {
  const response = await agent.write('POST', `${agent.space}/databases`, {
    name: 'Work',
    fields,
    ...body,
  });
  expect(response.statusCode, response.body).toBe(201);
  const made = response.json();
  const field = (name: string) =>
    made.fields.find((item: { name: string }) => item.name === name);
  const option = (name: string, choice: string) =>
    field(name).options.find((item: { name: string }) => item.name === choice)
      .id as string;
  return { id: made.id as string, made, field, option };
};

it('creates typed columns and a first view', async () => {
  const publish = vi.spyOn(eventBus, 'publish');
  const { id, made, field, option } = await create();
  expect(
    made.fields.map(({ name, type }: { name: string; type: string }) => ({
      name,
      type,
    }))
  ).toEqual(fields.map(({ name, type }) => ({ name, type })));
  expect(made.views).toEqual([
    { id: expect.any(String), name: 'Default', layout: 'table' },
  ]);
  const saved = await attributes<DatabaseAttributes>(id);
  expect(saved.fields[field('Status').id]).toMatchObject({
    type: 'select',
    options: { [option('Status', 'Closed')]: { name: 'Closed', color: 'red' } },
  });
  expect(
    publish.mock.calls.filter(([event]) => event.type === 'node.created')
  ).toHaveLength(2);
  publish.mockRestore();
});

it('writes rows by column and option name, and clears a cell', async () => {
  const { id, field, option } = await create();
  const response = await agent.write('POST', `${id}/records`, {
    records: [
      {
        name: 'First',
        values: {
          Note: 'n',
          Hours: 2.5,
          Paid: true,
          Due: '2026-02-28',
          Site: 'https://example.com/a',
          Mail: 'a@example.com',
          Phone: '+81 3 0000 0000',
          Status: 'Open',
          Tags: ['B', 'A'],
        },
      },
      { name: 'Second', values: { [field('Hours').id]: 1, Paid: false } },
    ],
  });
  expect(response.statusCode, response.body).toBe(201);
  const [first, second] = response.json().records;
  const saved = await attributes<RecordAttributes>(first.id);
  expect(saved).toMatchObject({ name: 'First', databaseId: id });
  expect(saved.fields).toEqual({
    [field('Note').id]: { type: 'text', value: 'n' },
    [field('Hours').id]: { type: 'number', value: 2.5 },
    [field('Paid').id]: { type: 'boolean', value: true },
    [field('Due').id]: { type: 'string', value: '2026-02-28T00:00:00.000Z' },
    [field('Site').id]: { type: 'string', value: 'https://example.com/a' },
    [field('Mail').id]: { type: 'string', value: 'a@example.com' },
    [field('Phone').id]: { type: 'string', value: '+81 3 0000 0000' },
    [field('Status').id]: { type: 'string', value: option('Status', 'Open') },
    [field('Tags').id]: {
      type: 'string_array',
      value: [option('Tags', 'B'), option('Tags', 'A')],
    },
  });
  expect((await attributes<RecordAttributes>(second.id)).fields).toEqual({
    [field('Hours').id]: { type: 'number', value: 1 },
  });

  const change = {
    expectedRevision: first.revision,
    name: 'Renamed',
    values: { Status: 'Closed', Due: null, Paid: false },
  };
  expect(
    (await agent.read('PATCH', `${first.id}/values`, change)).statusCode
  ).toBe(403);
  const updated = await agent.write('PATCH', `${first.id}/values`, change);
  expect(updated.statusCode, updated.body).toBe(200);
  const after = await attributes<RecordAttributes>(first.id);
  expect(after.name).toBe('Renamed');
  expect(after.fields[field('Status').id]!.value).toBe(
    option('Status', 'Closed')
  );
  expect(after.fields).not.toHaveProperty(field('Due').id);
  expect(after.fields).not.toHaveProperty(field('Paid').id);
  expect(after.fields[field('Note').id]).toEqual({ type: 'text', value: 'n' });
  expect(
    (await agent.write('PATCH', `${first.id}/values`, change)).statusCode
  ).toBe(409);
});

it('creates views with a group, filters and sorts', async () => {
  const { id, field, option } = await create();
  const add = async (view: object) => {
    const response = await agent.write('POST', `${id}/views`, { view });
    expect(response.statusCode, response.body).toBe(201);
    const made = response.json();
    return {
      made,
      saved: await attributes<DatabaseViewAttributes>(made.id),
    };
  };
  const board = await add({
    layout: 'board',
    name: 'Board',
    groupBy: 'Status',
    filters: {
      conditions: [
        { field: 'Status', operator: 'is_in', value: ['Open'] },
        { field: 'Hours', operator: 'is_greater_than', value: 1 },
      ],
    },
    sorts: [
      { field: 'Due', direction: 'asc' },
      { field: 'name', direction: 'desc' },
    ],
  });
  expect(board.saved).toMatchObject({
    parentId: id,
    layout: 'board',
    groupBy: field('Status').id,
  });
  expect(Object.values(board.saved.filters!)).toEqual([
    expect.objectContaining({
      fieldId: field('Status').id,
      operator: 'is_in',
      value: [option('Status', 'Open')],
    }),
    expect.objectContaining({ fieldId: field('Hours').id, value: 1 }),
  ]);
  expect(
    Object.values(board.saved.sorts!).map(({ fieldId }) => fieldId)
  ).toEqual([field('Due').id, 'name']);

  const table = await add({
    layout: 'table',
    name: 'Either',
    visibleFields: ['Due', 'Note'],
    filters: {
      match: 'any',
      conditions: [
        { field: 'Paid', operator: 'is_true' },
        { field: 'name', operator: 'contains', value: 'x' },
      ],
    },
  });
  expect(Object.values(table.saved.filters!)).toEqual([
    expect.objectContaining({ type: 'group', operator: 'or' }),
  ]);
  const shown = table.saved.fields!;
  expect(shown[field('Hours').id]!.display).toBe(false);
  expect(shown[field('Due').id]!.index! < shown[field('Note').id]!.index!).toBe(
    true
  );

  const timeline = await add({
    layout: 'timeline',
    name: 'Time',
    startField: 'Due',
  });
  expect(timeline.saved).toMatchObject({
    layout: 'table',
    timeline: { startFieldId: field('Due').id },
  });
  await add({ layout: 'calendar', name: 'Days', dateField: 'Due' });

  const listed = await agent.read('GET', `${id}/views`);
  expect(
    listed
      .json()
      .views.map(({ name, layout }: { name: string; layout: string }) => [
        name,
        layout,
      ])
  ).toEqual([
    ['Default', 'table'],
    ['Board', 'board'],
    ['Either', 'table'],
    ['Time', 'timeline'],
    ['Days', 'calendar'],
  ]);
});

it('refuses other Spaces, keys that only read, and wrong parents', async () => {
  const { id, made } = await create();
  const closed = (
    await agent.everywhere('POST', `${agent.hidden}/databases`, {
      name: 'Closed',
    })
  ).json();
  const before = await count();
  const view = { layout: 'table', name: 'x' };
  const records = [{ name: 'x' }];
  for (const response of [
    await agent.write('POST', `${agent.hidden}/databases`, { name: 'x' }),
    await agent.read('POST', `${agent.space}/databases`, { name: 'x' }),
    await agent.write('POST', `${id}/databases`, { name: 'x' }),
    await agent.write('POST', `${closed.id}/records`, { records }),
    await agent.read('POST', `${id}/records`, { records }),
    await agent.write('POST', `${agent.space}/records`, { records }),
    await agent.write('POST', `${closed.id}/views`, { view }),
    await agent.read('POST', `${id}/views`, { view }),
    await agent.write('POST', `${made.views[0].id}/views`, { view }),
  ])
    expect(response.statusCode).toBe(403);
  expect((await agent.write('GET', `${closed.id}/views`)).statusCode).toBe(404);
  expect(await count()).toBe(before);
});

it('writes nothing of a request that is partly wrong and says where', async () => {
  const { id } = await create();
  const record = (values: object) => ({
    records: [{ name: 'ok' }, { name: 'x', values }],
  });
  const view = (rest: object) => ({
    view: { layout: 'table', name: 'x', ...rest },
  });
  const condition = (item: object) => view({ filters: { conditions: [item] } });
  const base = { name: 'x' };
  const cell = 'records[1].values';
  const before = await count();
  for (const [route, body, path] of [
    ['databases', { fields }, 'name'],
    [
      'databases',
      { ...base, fields: [{ type: 'formula', name: 'F' }] },
      'fields[0].type',
    ],
    [
      'databases',
      { ...base, fields: [fields[0], fields[0]] },
      'fields[1].name',
    ],
    ['databases', { ...base, fields: Array(51).fill(fields[0]) }, 'fields'],
    [
      'databases',
      {
        ...base,
        fields,
        views: [{ layout: 'board', name: 'B', groupBy: 'Due' }],
      },
      'views[0].groupBy',
    ],
    [
      'databases',
      { ...base, views: Array(11).fill({ layout: 'table', name: 'V' }) },
      'views',
    ],
    ['records', { records: [] }, 'records'],
    ['records', { records: Array(101).fill({ name: 'x' }) }, 'records'],
    ['records', { records: [{ values: {} }] }, 'records[0].name'],
    ['records', record({ Missing: 'x' }), `${cell}.Missing`],
    ['records', record({ Hours: '2' }), `${cell}.Hours`],
    ['records', record({ Due: '2026-02-30' }), `${cell}.Due`],
    ['records', record({ Site: 'example' }), `${cell}.Site`],
    ['records', record({ Mail: 'nobody' }), `${cell}.Mail`],
    ['records', record({ Status: 'Lost' }), `${cell}.Status`],
    ['records', record({ Tags: 'A' }), `${cell}.Tags`],
    ['records', record({ Note: 'x'.repeat(100_001) }), `${cell}.Note`],
    ['views', {}, 'view'],
    ['views', view({ layout: 'canvas' }), 'view.layout'],
    [
      'views',
      view({ sorts: [{ field: 'Gone', direction: 'asc' }] }),
      'view.sorts[0].field',
    ],
    [
      'views',
      condition({ field: 'Hours', operator: 'contains', value: 1 }),
      'view.filters.conditions[0].operator',
    ],
    [
      'views',
      condition({ field: 'Hours', operator: 'is_equal_to' }),
      'view.filters.conditions[0].value',
    ],
  ] as const) {
    const target = route === 'databases' ? agent.space : id;
    const response = await agent.write('POST', `${target}/${route}`, body);
    expect([response.statusCode, response.json().errors?.[0].path]).toEqual([
      422,
      path,
    ]);
  }
  expect(await count()).toBe(before);
});

it('takes back a database whose view cannot be stored', async () => {
  const before = await count();
  const persist = nodeLibrary.persistNodeCreation;
  const failing = vi
    .spyOn(nodeLibrary, 'persistNodeCreation')
    .mockImplementation(async (tx, input) =>
      input.attributes.type === 'database_view' ? null : persist(tx, input)
    );
  const response = await agent.write('POST', `${agent.space}/databases`, {
    name: 'Half',
  });
  failing.mockRestore();
  expect(response.statusCode).toBe(500);
  expect(await count()).toBe(before);
});

it('adds no view to a locked database', async () => {
  const { id } = await create();
  await updateNode({
    nodeId: id,
    userId: agent.userId,
    workspaceId: agent.workspaceId,
    updater: (current) =>
      current.type === 'database' ? { ...current, locked: true } : null,
  });
  const response = await agent.write('POST', `${id}/views`, {
    view: { layout: 'table', name: 'x' },
  });
  expect(response.statusCode).toBe(422);
  expect(response.json().errors[0].message).toContain('locked');
});
