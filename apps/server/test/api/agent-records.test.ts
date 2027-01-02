import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  generateId,
  IdType,
  type RecordAttributes,
  type RecordNode,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { eventBus } from '@colanode/server/lib/event-bus';
import { updateNode } from '@colanode/server/lib/nodes';

import { seedAgent } from '../helpers/agent';
import { buildTestApp } from '../helpers/app';

const app = buildTestApp();
afterAll(() => app.close());

let agent: Awaited<ReturnType<typeof seedAgent>>;
beforeAll(async () => {
  agent = await seedAgent(app, '127.23');
});

type Item = Pick<RecordNode, 'id' | 'name' | 'fields'> & {
  revision: string;
  archived?: boolean;
};
type Page = { items: Item[]; nextCursor: string | null };
type Outcome = { id: string; status: string; revision?: string };

const seed = async (names: string[], values: object = {}) => {
  const made = await agent.write('POST', `${agent.space}/databases`, {
    name: 'Work',
    fields: [
      { type: 'text', name: 'Note' },
      { type: 'number', name: 'Hours' },
      { type: 'select', name: 'Status', options: ['Open', 'Done'] },
    ],
  });
  expect(made.statusCode, made.body).toBe(201);
  const { id, fields } = made.json();
  const rows = await agent.write('POST', `${id}/records`, {
    records: names.map((name) => ({ name, values })),
  });
  expect(rows.statusCode, rows.body).toBe(201);
  return {
    id: id as string,
    rows: rows.json().records as { id: string; revision: string }[],
    field: (name: string): string =>
      fields.find((item: { name: string }) => item.name === name).id,
  };
};
const read = async (id: string, query = ''): Promise<Page> => {
  const response = await agent.read('GET', `${id}/records${query}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const change = async (id: string, records: object[]): Promise<Outcome[]> => {
  const response = await agent.write('PATCH', `${id}/records`, { records });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().records;
};
const attributes = async (id: string) =>
  (
    await database
      .selectFrom('nodes')
      .select('attributes')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  ).attributes as RecordAttributes;
const countUpdates = async (id: string) =>
  (
    await database
      .selectFrom('node_updates')
      .select('id')
      .where('node_id', '=', id)
      .execute()
  ).length;
/** Somebody types into a cell in the app. */
const type = (id: string, field: string, value: string) =>
  updateNode({
    nodeId: id,
    userId: agent.userId,
    workspaceId: agent.workspaceId,
    updater: (current) =>
      current.type === 'record'
        ? {
            ...current,
            fields: { ...current.fields, [field]: { type: 'text', value } },
          }
        : null,
  });
const archive = (id: string) =>
  database
    .insertInto('node_archives')
    .values({
      node_id: id,
      workspace_id: agent.workspaceId,
      archived_at: new Date(),
      archived_by: agent.userId,
    })
    .execute();

it('reads rows in pages, as the route for one row answers them', async () => {
  const { id, rows } = await seed(['A', 'B', 'C'], { Hours: 2, Note: 'n' });
  const all = await read(id);
  expect(all.nextCursor).toBeNull();
  expect(all.items.map((item) => item.id)).toEqual(
    rows.map((row) => row.id).sort()
  );
  for (const item of all.items) {
    const single = (await agent.read('GET', item.id)).json();
    expect(item).toEqual({
      id: single.id,
      name: single.name,
      revision: single.revision,
      fields: single.fields,
      rollups: single.rollups,
    });
  }

  const first = await read(id, '?limit=2');
  expect(first.items).toEqual(all.items.slice(0, 2));
  expect(first.nextCursor).toBe(first.items[1]!.id);
  const second = await read(id, `?limit=2&after=${first.nextCursor}`);
  expect(second).toEqual({ items: all.items.slice(2), nextCursor: null });
  // A page that ends with the last row says so.
  expect((await read(id, '?limit=3')).nextCursor).toBeNull();
  for (const query of ['?limit=0', '?limit=101', '?after=x'])
    expect((await agent.read('GET', `${id}/records${query}`)).statusCode).toBe(
      400
    );
});

it('ends a page before it gets too large, but never empty', async () => {
  const { id } = await seed(['A', 'B', 'C', 'D', 'E'], {
    Note: 'x'.repeat(100_000),
  });
  const { items } = await read(id);
  for (const item of items.slice(0, 2))
    await type(item.id, Object.keys(item.fields)[0]!, 'y'.repeat(1_100_000));
  const seen: string[] = [];
  const sizes: number[] = [];
  let after: string | null = null;
  do {
    const page: Page = await read(id, after ? `?after=${after}` : '');
    seen.push(...page.items.map((item) => item.id));
    sizes.push(page.items.length);
    after = page.nextCursor;
  } while (after);
  expect(sizes).toEqual([1, 1, 3]);
  expect(seen).toEqual(items.map((item) => item.id));
});

it('changes many rows and publishes each of them once', async () => {
  const { id, rows, field } = await seed(['A', 'B', 'C'], { Note: 'n' });
  const publish = vi.spyOn(eventBus, 'publish');
  const outcomes = await change(id, [
    {
      id: rows[2]!.id,
      expectedRevision: rows[2]!.revision,
      values: { Hours: 3, Note: null },
    },
    { id: rows[0]!.id, expectedRevision: rows[0]!.revision, name: 'Renamed' },
    { id: rows[1]!.id, expectedRevision: rows[1]!.revision, name: 'B' },
  ]);
  expect(outcomes).toEqual([
    { id: rows[2]!.id, status: 'updated', revision: expect.any(String) },
    { id: rows[0]!.id, status: 'updated', revision: expect.any(String) },
    { id: rows[1]!.id, status: 'unchanged', revision: rows[1]!.revision },
  ]);
  expect(
    publish.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === 'node.updated')
      .map((event) => 'nodeId' in event && event.nodeId)
  ).toEqual([rows[2]!.id, rows[0]!.id]);
  publish.mockRestore();
  expect((await attributes(rows[2]!.id)).fields).toEqual({
    [field('Hours')]: { type: 'number', value: 3 },
  });
  expect(await attributes(rows[0]!.id)).toMatchObject({
    name: 'Renamed',
    fields: { [field('Note')]: { type: 'text', value: 'n' } },
  });
  // The answered revision is good for the next change.
  expect(
    await change(id, [
      {
        id: rows[2]!.id,
        expectedRevision: outcomes[0]!.revision,
        values: { Hours: 4 },
      },
    ])
  ).toMatchObject([{ status: 'updated' }]);
});

it('leaves out only the rows that cannot be written', async () => {
  const { id, rows, field } = await seed(['A', 'B', 'C']);
  const other = await seed(['Other']);
  await type(rows[0]!.id, field('Note'), 'typed by somebody');
  await archive(rows[1]!.id);
  await archive(other.rows[0]!.id);
  const missing = generateId(IdType.Record);
  const values = { Note: 'by the agent' };
  const targets = [
    ...rows,
    other.rows[0]!,
    { id: missing, revision: '1' },
    { id: id, revision: '1' },
  ];
  const outcomes = await change(
    id,
    targets.map((row) => ({
      id: row.id,
      expectedRevision: row.revision,
      values,
    }))
  );
  expect(outcomes).toEqual([
    { id: rows[0]!.id, status: 'conflict' },
    { id: rows[1]!.id, status: 'archived' },
    { id: rows[2]!.id, status: 'updated', revision: expect.any(String) },
    { id: other.rows[0]!.id, status: 'unavailable' },
    { id: missing, status: 'unavailable' },
    { id, status: 'unavailable' },
  ]);
  const note = async (row: string) =>
    (await attributes(row)).fields[field('Note')]?.value;
  expect(await note(rows[0]!.id)).toBe('typed by somebody');
  expect(await note(rows[1]!.id)).toBeUndefined();
  expect(await note(rows[2]!.id)).toBe('by the agent');
  expect((await attributes(other.rows[0]!.id)).fields).toEqual({});

  expect((await read(id)).items.map((item) => item.name)).toEqual(
    (await read(id, '?includeArchived=true')).items
      .filter((item) => !item.archived)
      .map((item) => item.name)
  );
  expect((await read(id, '?includeArchived=true')).items).toHaveLength(3);
});

it('writes nothing twice when a request is sent again', async () => {
  const { id, rows, field } = await seed(['A', 'B'], { Note: 'n' });
  const records = rows.map((row) => ({
    id: row.id,
    expectedRevision: row.revision,
    name: 'New',
    values: { Hours: 5, Note: null },
  }));
  await change(id, records);
  const before = await Promise.all(rows.map((row) => countUpdates(row.id)));
  // No revision, as the agent has not seen what else may have changed.
  expect(await change(id, records)).toEqual(
    rows.map((row) => ({ id: row.id, status: 'unchanged' }))
  );
  expect(await Promise.all(rows.map((row) => countUpdates(row.id)))).toEqual(
    before
  );
  await type(rows[0]!.id, field('Note'), 'later');
  expect(await change(id, records)).toEqual([
    { id: rows[0]!.id, status: 'conflict' },
    { id: rows[1]!.id, status: 'unchanged' },
  ]);
});

it('writes a row once when the same change arrives together', async () => {
  const { id, rows } = await seed(['A', 'B', 'C']);
  const records = rows.map((row) => ({
    id: row.id,
    expectedRevision: row.revision,
    values: { Hours: 1 },
  }));
  const answers = await Promise.all([
    change(id, records),
    change(id, [...records].reverse()),
    // Another key does not wait for its turn, only for the rows.
    agent
      .everywhere('PATCH', `${id}/records`, { records })
      .then((response) => response.json().records as Outcome[]),
  ]);
  for (const row of rows)
    expect(
      answers
        .map((answer) => answer.find((item) => item.id === row.id)!.status)
        .sort()
    ).toEqual(['unchanged', 'unchanged', 'updated']);
});

it('writes nothing of a request with a mistake and says where', async () => {
  const { id, rows } = await seed(['A', 'B']);
  const [first, second] = rows.map((row) => ({
    id: row.id,
    expectedRevision: row.revision,
  }));
  const ok = { ...first, values: { Hours: 1 } };
  for (const [records, path] of [
    [[], 'records'],
    [Array(101).fill(ok), 'records'],
    [[ok, { ...second, values: { Gone: 1 } }], 'records[1].values.Gone'],
    [
      [ok, { ...second, values: { Status: 'Lost' } }],
      'records[1].values.Status',
    ],
    [[ok, { id: second!.id, values: {} }], 'records[1].expectedRevision'],
    [[ok, { ...second, value: {} }], 'records[1]'],
    [[ok, ok], 'records[1].id'],
  ] as const) {
    const response = await agent.write('PATCH', `${id}/records`, { records });
    expect([response.statusCode, response.json().errors?.[0].path]).toEqual([
      422,
      path,
    ]);
  }
  expect((await attributes(rows[0]!.id)).fields).toEqual({});
});

it('refuses other Spaces, keys that only read, and archived databases', async () => {
  const { id, rows } = await seed(['A']);
  const records = [
    { id: rows[0]!.id, expectedRevision: rows[0]!.revision, name: 'x' },
  ];
  const closed = (
    await agent.everywhere('POST', `${agent.hidden}/databases`, { name: 'C' })
  ).json().id;
  for (const response of [
    await agent.read('PATCH', `${id}/records`, { records }),
    await agent.write('PATCH', `${closed}/records`, { records }),
    await agent.write('PATCH', `${agent.space}/records`, { records }),
    await agent.write('PATCH', `${rows[0]!.id}/records`, { records }),
  ])
    expect(response.statusCode).toBe(403);
  for (const target of [closed, agent.space, rows[0]!.id])
    expect((await agent.write('GET', `${target}/records`)).statusCode).toBe(
      404
    );
  await archive(id);
  expect(
    (await agent.write('PATCH', `${id}/records`, { records })).statusCode
  ).toBe(409);
  expect((await attributes(rows[0]!.id)).name).toBe('A');
});

it('skips a locked row in a batch and rejects individual writes', async () => {
  const { id, rows, field } = await seed(['A', 'B', 'C']);
  const target = rows[1]!.id;
  await updateNode({
    nodeId: target,
    userId: agent.userId,
    workspaceId: agent.workspaceId,
    updater: (current) =>
      current.type === 'record' ? { ...current, locked: true } : null,
  });
  const { items } = await read(id);
  expect(items.find((item) => item.id === target)).toMatchObject({
    locked: true,
  });
  const response = await agent.write('PATCH', id + '/records', {
    records: rows.map((row) => ({
      id: row.id,
      expectedRevision: items.find((item) => item.id === row.id)!.revision,
      values: { Hours: 3 },
    })),
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().records).toMatchObject(
    rows.map(({ id }) => ({ id, status: id === target ? 'locked' : 'updated' }))
  );
  expect(response.json().records[1]).toEqual({ id: target, status: 'locked' });
  for (const row of rows)
    expect((await attributes(row.id)).fields[field('Hours')]).toEqual(
      row.id === target ? undefined : { type: 'number', value: 3 }
    );
  const single = await agent.write('PATCH', target + '/values', {
    expectedRevision: items.find((item) => item.id === target)!.revision,
    values: { Hours: 5 },
  });
  expect(single.statusCode, single.body).toBe(409);
  const refused = {
    locked: true,
    message: expect.stringContaining('This record is locked.'),
  };
  expect(single.json()).toEqual(refused);
  const body = await agent.write('POST', target + '/body/append', {
    expectedRevision: null,
    text: 'Change',
  });
  expect(body.statusCode, body.body).toBe(409);
  expect(body.json()).toEqual(refused);
});
