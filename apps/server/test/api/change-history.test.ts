import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import {
  BODY_FORM,
  generateId,
  getNodeModel,
  IdType,
  MutationStatus,
  readFieldCell,
  richTextContentSchema,
  writeCell,
  type Block,
  type DatabaseAttributes,
  type DocumentContent,
  type FieldAttributes,
  type FieldValue,
  type HistoryBodyResponse,
  type HistoryEntry,
  type HistoryResponse,
  type NodeAttributes,
  type RecordAttributes,
} from '@colanode/core';
import { encodeState, holdsBlockText, YDoc } from '@colanode/crdt';
import { database } from '@colanode/server/data/database';
import { initRedis, redis } from '@colanode/server/data/redis';
import { documentUpdatesMergeHandler } from '@colanode/server/jobs/document-updates-merge';
import { nodeUpdatesMergeHandler } from '@colanode/server/jobs/node-updates-merge';
import { config } from '@colanode/server/lib/config';
import { setCounter } from '@colanode/server/lib/counters';
import { expireDocumentHistory } from '@colanode/server/lib/document-history-retention';
import {
  runFieldChange,
  type FieldChangeJob,
} from '@colanode/server/lib/field-changes';
import { renewHistory } from '@colanode/server/lib/node-history';
import { createNode } from '@colanode/server/lib/nodes';
import { jobService } from '@colanode/server/services/job-service';

import { buildTestApp } from '../helpers/app';
import { OlderBody } from '../helpers/older-body';
import {
  buildAuthHeader,
  createAccount,
  createDevice,
  createUser,
  createWorkspace,
} from '../helpers/seed';

const app = buildTestApp();
const jobs: FieldChangeJob[] = [];
beforeAll(async () => {
  if (!redis.isOpen) await initRedis();
  vi.spyOn(jobService, 'addJob').mockImplementation(async (job) => {
    if (job.type === 'field.change') jobs.push(job);
  });
  await app.ready();
});
afterAll(() => app.close());

const minute = 60_000;
const day = 24 * 60 * minute;
const text = (value: string): FieldValue => ({ type: 'text', value });
const field = (
  type: string,
  name: string,
  more: object = {}
): FieldAttributes =>
  ({
    id: generateId(IdType.Field),
    type,
    name,
    index: 'a0',
    ...more,
  }) as FieldAttributes;

const setUp = async (fields: FieldAttributes[] = []) => {
  const accounts = [];
  for (let at = 0; at < 3; at += 1) accounts.push(await createAccount());
  const workspace = await createWorkspace({ createdBy: accounts[0]!.id });
  const people = [];
  for (const [at, account] of accounts.entries()) {
    const user = await createUser({
      account,
      role: at ? 'collaborator' : 'owner',
      workspaceId: workspace.id,
    });
    const { token } = await createDevice({ accountId: account.id });
    people.push({ id: user.id, token });
  }
  const [owner, editor, viewer] = people as [Person, Person, Person];
  const spaceId = generateId(IdType.Space);
  const add = async (type: IdType, attributes: NodeAttributes) => {
    const nodeId = type === IdType.Space ? spaceId : generateId(type);
    const created = await createNode({
      nodeId,
      rootId: spaceId,
      userId: owner.id,
      workspaceId: workspace.id,
      attributes,
    });
    expect(created).toBe(true);
    // Made before anything the tests do to it.
    await sql`update node_updates set created_at = now() - interval '29 days'
      where node_id = ${nodeId}`.execute(database);
    return nodeId;
  };
  const space = {
    type: 'space',
    name: 'Studio',
    visibility: 'private',
    collaborators: {
      [owner.id]: 'admin',
      [editor.id]: 'editor',
      [viewer.id]: 'viewer',
    },
  } as const;
  await add(IdType.Space, space);
  const databaseId = await add(IdType.Database, {
    type: 'database',
    name: 'Shots',
    parentId: spaceId,
    fields: Object.fromEntries(fields.map((one) => [one.id, one])),
  });
  const recordId = await add(IdType.Record, {
    type: 'record',
    name: 'cut_010',
    parentId: databaseId,
    databaseId,
    fields: {},
  });

  const url = `/client/v1/workspaces/${workspace.id}`;
  const request = (person: Person, path: string, payload?: object) =>
    app.inject({
      method: payload ? 'POST' : 'GET',
      url: `${url}/${path}`,
      headers: buildAuthHeader(person.token),
      payload,
    });
  const list = async (person = editor, nodeId = recordId, before?: string) => {
    const response = await request(
      person,
      `change-history/${nodeId}${before ? `?before=${before}` : ''}`
    );
    expect(response.statusCode, response.body).toBe(200);
    return response.json<HistoryResponse>();
  };

  const readUpdates = async (
    table: 'node_updates' | 'document_updates',
    id: string
  ) => {
    const rows =
      table === 'node_updates'
        ? await database
            .selectFrom('node_updates')
            .select('data')
            .where('node_id', '=', id)
            .execute()
        : await database
            .selectFrom('document_updates')
            .select('data')
            .where('document_id', '=', id)
            .execute();
    return rows.map(({ data }) => data);
  };
  const readDoc = async (
    table: 'node_updates' | 'document_updates',
    id: string
  ) =>
    new YDoc(
      await readUpdates(table, id),
      table === 'document_updates' ? id : undefined
    );
  const send = async (person: Person, mutation: object) => {
    const response = await request(person, 'mutations', {
      mutations: [mutation],
    });
    return response.json<{ results: { status: number }[] }>().results[0]!
      .status;
  };
  const sendValues = async (
    person: Person,
    data: Uint8Array,
    ago = 0,
    nodeId = recordId
  ) => {
    const createdAt = new Date(Date.now() - ago).toISOString();
    expect(
      await send(person, {
        id: generateId(IdType.Mutation),
        createdAt,
        type: 'node.update',
        data: {
          nodeId,
          updateId: generateId(IdType.Update),
          createdAt,
          data: encodeState(data),
        },
      })
    ).toBe(MutationStatus.OK);
  };
  /** An edit made `ago` on a device. The answer sends it. */
  const prepare = async <T extends NodeAttributes>(
    person: Person,
    ago: number,
    change: (attributes: T) => void,
    nodeId = recordId
  ) => {
    const doc = await readDoc('node_updates', nodeId);
    const attributes = doc.getObject<T>();
    change(attributes);
    const data = doc.update(
      getNodeModel(attributes.type).attributesSchema,
      attributes
    )!;
    return () => sendValues(person, data, ago, nodeId);
  };
  const edit = async <T extends NodeAttributes = RecordAttributes>(
    person: Person,
    ago: number,
    change: (attributes: T) => void,
    nodeId?: string
  ) => (await prepare<T>(person, ago, change, nodeId))();
  const set = (
    person: Person,
    ago: number,
    { id }: FieldAttributes,
    value: FieldValue | null
  ) =>
    edit(person, ago, ({ fields }) => {
      if (value) fields[id] = value;
      else delete fields[id];
    });

  const sendBody = async (
    person: Person,
    data: Uint8Array,
    ago = 0,
    nodeId = recordId
  ) => {
    const createdAt = new Date(Date.now() - ago).toISOString();
    expect(
      await send(person, {
        id: generateId(IdType.Mutation),
        createdAt,
        type: 'document.update',
        data: {
          documentId: nodeId,
          updateId: generateId(IdType.Update),
          createdAt,
          data: encodeState(data),
          form: holdsBlockText(data) ? BODY_FORM : undefined,
        },
      })
    ).toBe(MutationStatus.OK);
  };
  /** A device that writes on without anything reaching it. */
  const openDevice = async (person: Person, nodeId = recordId) => {
    const doc = new OlderBody(await readUpdates('document_updates', nodeId));
    return (change: (blocks: Record<string, Block>) => void, ago = 0) => {
      const data = doc.change(change);
      return () => sendBody(person, data, ago, nodeId);
    };
  };
  /** Writes the body on a device. The answer sends it. */
  const prepareBody = async (
    person: Person,
    change: (blocks: Record<string, Block>) => void,
    nodeId = recordId
  ) => {
    const doc = await readDoc('document_updates', nodeId);
    const content = doc.getObject<DocumentContent>();
    change(content.blocks);
    const data = doc.update(richTextContentSchema, content)!;
    return () => sendBody(person, data, 0, nodeId);
  };
  const write = async (
    person: Person,
    change: (blocks: Record<string, Block>) => void,
    nodeId?: string
  ) => (await prepareBody(person, change, nodeId))();
  const createBody = async (nodeId = recordId) => {
    const device = await openDevice(owner, nodeId);
    await device((blocks) => {
      blocks.one = line('one', nodeId, 'a0', 'first');
      blocks.two = line('two', nodeId, 'a1', 'second');
    })();
  };
  /** Lets the time pass that a copy of the body is kept for. */
  const passTime = (ago = 10 * minute) =>
    sql`update document_history
      set captured_at = captured_at - ${ago} * interval '1 ms'
      where document_id = ${recordId}`.execute(database);
  const body = async (nodeId = recordId) => {
    const { content } = await database
      .selectFrom('documents')
      .select('content')
      .where('id', '=', nodeId)
      .executeTakeFirstOrThrow();
    // Devices build the same from the updates.
    const doc = await readDoc('document_updates', nodeId);
    expect(doc.getObject()).toEqual(content);
    return Object.values(content.blocks)
      .sort((a, b) => (a.index < b.index ? -1 : 1))
      .map(({ content }) => content?.map((leaf) => leaf.text).join('') ?? '');
  };
  const bodies = async (nodeId?: string) =>
    (await list(editor, nodeId)).entries.filter(
      (entry): entry is Extract<HistoryEntry, { kind: 'body' }> =>
        entry.kind === 'body'
    );
  const lostBodies = async (nodeId?: string) =>
    (await list(editor, nodeId)).entries.filter(
      (entry): entry is LostBody => entry.kind === 'lost-body'
    );
  const details = async (entry: BodyEntry) => {
    const response = await request(
      editor,
      `change-history/${recordId}/body?${new URLSearchParams(entry.range)}`
    );
    expect(response.statusCode, response.body).toBe(200);
    return response.json<HistoryBodyResponse>().changes;
  };
  const restoreBody = (entry: BodyEntry, person = editor, nodeId = recordId) =>
    request(person, `change-history/${nodeId}/body/restore`, entry.range);

  const setSpace = (role: 'editor' | 'viewer' | null) => {
    const collaborators: Record<string, string> = { [owner.id]: 'admin' };
    if (role) collaborators[editor.id] = role;
    return database
      .updateTable('nodes')
      .set({ attributes: JSON.stringify({ ...space, collaborators }) })
      .where('id', '=', spaceId)
      .execute();
  };
  return {
    owner,
    editor,
    viewer,
    spaceId,
    databaseId,
    recordId,
    add,
    request,
    list,
    sendValues,
    prepare,
    edit,
    set,
    prepareBody,
    openDevice,
    write,
    createBody,
    passTime,
    body,
    bodies,
    lostBodies,
    details,
    restoreBody,
    setSpace,
    readDoc,
  };
};
type Person = { id: string; token: string };
type LostBody = Extract<HistoryEntry, { kind: 'lost-body' }>;
type BodyEntry = Extract<HistoryEntry, { kind: 'body' }> | LostBody;

const say = (value: string) => [{ type: 'text', text: value }];

const line = (id: string, parentId: string, index: string, value: string) => ({
  id,
  type: 'paragraph',
  parentId,
  index,
  content: [{ type: 'text', text: value }],
});

/** The changes without what is different in every run. */
const shorten = (entries: HistoryEntry[]) =>
  entries.map((entry) => {
    if (entry.kind === 'body' || entry.kind === 'lost-body')
      return [entry.kind, entry.changes, entry.userIds];
    if (entry.kind === 'lost-text')
      return [entry.kind, entry.text, entry.userIds[0]];
    const plain = (value: typeof entry.before) =>
      value === null || typeof value === 'string'
        ? value
        : (Object.values(value)[0]?.value ?? null);
    return [
      entry.kind,
      plain(entry.before),
      plain(entry.after),
      entry.userIds[0],
    ];
  });

const merge = {
  enabled: true,
  cron: '',
  batchSize: 500,
  mergeWindow: 3600,
  cutoffWindow: 7200,
} as const;
/** Runs the merge jobs on what there is of one page or row. */
const mergeUpdates = async (id: string, run: () => Promise<void>) => {
  const { nodeUpdatesMerge, documentUpdatesMerge } = config.jobs;
  Object.assign(config.jobs, {
    nodeUpdatesMerge: merge,
    documentUpdatesMerge: merge,
  });
  try {
    // The rows of the other tests are too new to be merged.
    for (const [table, owner, cursor] of [
      ['node_updates', 'node_id', 'node.updates.merge.cursor'],
      ['document_updates', 'document_id', 'document.updates.merge.cursor'],
    ] as const) {
      const { rows } = await sql<{ first: string | null }>`
        select min(revision) as first from ${sql.table(table)}
        where ${sql.ref(owner)} = ${id}`.execute(database);
      const { first } = rows[0]!;
      if (first !== null)
        await setCounter(database, cursor, BigInt(first) - 1n);
    }
    await run();
  } finally {
    Object.assign(config.jobs, { nodeUpdatesMerge, documentUpdatesMerge });
  }
};

it('lists who changed which value and when, the newest first', async () => {
  const note = field('text', 'Note');
  const status = field('select', 'Status');
  const t = await setUp([note, status]);
  await t.set(t.editor, 60 * minute, note, text('sky'));
  await t.set(t.owner, 50 * minute, status, { type: 'string', value: 'open' });
  await t.set(t.owner, 40 * minute, note, null);
  const at = Date.now() - 30 * minute;
  await t.edit(t.editor, 30 * minute, (record) => {
    record.name = 'cut_010_v2';
  });

  const { entries, nextCursor } = await t.list();
  expect(shorten(entries)).toEqual([
    ['name', 'cut_010', 'cut_010_v2', t.editor.id],
    ['field', 'sky', null, t.owner.id],
    ['field', null, 'open', t.owner.id],
    ['field', null, 'sky', t.editor.id],
  ]);
  expect(Math.abs(Date.parse(entries[0]!.at) - at)).toBeLessThan(5_000);
  expect(nextCursor).toBeNull();
});

it('shows what one person wrote in one go as one change', async () => {
  const note = field('text', 'Note');
  const t = await setUp([note]);
  await t.set(t.editor, 40 * minute, note, text('a'));
  await t.set(t.editor, 39 * minute, note, text('a bl'));
  await t.set(t.editor, 38 * minute, note, text('a blue sky'));
  await t.set(t.owner, 37 * minute, note, text('a red sky'));
  await t.set(t.editor, 36 * minute, note, text('a red sea'));
  await t.set(t.editor, 20 * minute, note, text('the sea'));
  // Going back right after is not hidden, and neither is what it undid.
  await t.set(t.editor, 19 * minute, note, text('a red sea'));
  expect(shorten((await t.list()).entries)).toEqual([
    ['field', 'the sea', 'a red sea', t.editor.id],
    ['field', 'a red sea', 'the sea', t.editor.id],
    ['field', 'a red sky', 'a red sea', t.editor.id],
    ['field', 'a blue sky', 'a red sky', t.owner.id],
    ['field', null, 'a blue sky', t.editor.id],
  ]);
});

it('says what an edit did when two were made at once or one offline', async () => {
  const take = field('number', 'Take');
  const note = field('text', 'Note');
  const t = await setUp([take, note]);
  await t.set(t.owner, 300 * minute, take, { type: 'number', value: 1 });
  const offline = await t.prepare<RecordAttributes>(
    t.editor,
    200 * minute,
    ({ fields }) => {
      fields[note.id] = text('from the train');
    }
  );
  const one = await t.prepare<RecordAttributes>(
    t.owner,
    100 * minute,
    ({ fields }) => {
      fields[take.id] = { type: 'number', value: 2 };
    }
  );
  const other = await t.prepare<RecordAttributes>(
    t.editor,
    99 * minute,
    ({ fields }) => {
      fields[take.id] = { type: 'number', value: 3 };
    }
  );
  await one();
  await other();
  await offline();

  const { entries } = await t.list();
  const doc = await t.readDoc('node_updates', t.recordId);
  const { fields } = doc.getObject<RecordAttributes>();
  const takes = entries.filter(
    (entry) => entry.kind === 'field' && entry.fieldId === take.id
  );
  // The value there is now is the one the newest change ends with.
  expect(takes[0]).toMatchObject({ after: { [take.id]: fields[take.id] } });
  // An edit from offline stands at the time it was made.
  expect(shorten(entries).at(-2)).toEqual([
    'field',
    null,
    'from the train',
    t.editor.id,
  ]);
});

it('goes on after the first fifty', async () => {
  const take = field('number', 'Take');
  const t = await setUp([take]);
  for (let value = 1; value <= 53; value += 1)
    await t.set(t.editor, (60 - value) * 10 * minute, take, {
      type: 'number',
      value,
    });
  const first = await t.list();
  expect(first.entries).toHaveLength(50);
  // Something new in the meantime does not shift the rest.
  await t.set(t.owner, 0, take, null);
  const rest = await t.list(t.editor, t.recordId, first.nextCursor!);
  expect(shorten(rest.entries).map((entry) => entry[2])).toEqual([3, 2, 1]);
  expect(rest.nextCursor).toBeNull();
});

it('shows nothing to people who cannot edit, or not any more', async () => {
  const note = field('text', 'Note');
  const t = await setUp([note]);
  await t.set(t.editor, 5 * minute, note, text('sky'));
  await t.createBody();
  await (
    await t.openDevice(t.editor)
  )((blocks) => {
    blocks.one!.content = say('changed');
  })();
  const [entry] = await t.bodies();
  const { from, to } = entry!.range;
  const winner = (await t.openDevice(t.owner))((blocks) => {
    delete blocks.two;
  });
  const loser = (await t.openDevice(t.editor))((blocks) => {
    blocks.two!.content = say('second lost');
  });
  await winner();
  await loser();
  const [lost] = await t.lostBodies();
  const refused = async (person: Person) => {
    for (const response of [
      await t.request(person, `change-history/${t.recordId}`),
      await t.request(
        person,
        `change-history/${t.recordId}/body?from=${from}&to=${to}`
      ),
      await t.restoreBody(entry!, person),
      await t.request(
        person,
        `change-history/${t.recordId}/body?${new URLSearchParams(lost!.range)}`
      ),
      await t.restoreBody(lost!, person),
    ]) {
      // 403 is for somebody outside of the workspace.
      expect([403, 404]).toContain(response.statusCode);
      expect(response.body).not.toContain('sky');
      expect(response.body).not.toContain('first');
      expect(response.body).not.toContain('lost');
    }
  };
  await refused(t.viewer);
  const stranger = await setUp();
  await refused(stranger.owner);

  await t.setSpace('viewer');
  await refused(t.editor);
  await t.setSpace(null);
  await refused(t.editor);
  expect(await t.body()).toEqual(['changed']);

  await t.setSpace('editor');
  const response = await t.request(t.editor, `change-history/${t.recordId}`);
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
});

it('keeps the changes from before the type of a column was changed', async () => {
  const price = field('text', 'Price');
  const note = field('text', 'Note');
  const t = await setUp([price, note]);
  await t.set(t.editor, 90 * minute, price, text('1,300'));
  await t.set(t.owner, 80 * minute, price, text('about 90'));
  await t.set(t.editor, 70 * minute, price, text('1,500'));
  await t.set(t.owner, 60 * minute, note, text('checked'));

  const started = await t.request(t.owner, 'field-changes/start', {
    databaseId: t.databaseId,
    fieldId: price.id,
    type: 'number',
  });
  expect(started.statusCode, started.body).toBe(200);
  for (let job = jobs.shift(); job; job = jobs.shift())
    await runFieldChange(job);

  const { entries } = await t.list();
  // The change of type itself is not in the list.
  expect(shorten(entries)).toEqual([
    ['field', null, 'checked', t.owner.id],
    ['field', 'about 90', 1500, t.editor.id],
    ['field', 1300, 'about 90', t.owner.id],
    ['field', null, 1300, t.editor.id],
  ]);

  const { fields } = (
    await t.readDoc('node_updates', t.databaseId)
  ).getObject<DatabaseAttributes>();
  const now = Object.values(fields).find(({ name }) => name === 'Price')!;
  const read = async () =>
    readFieldCell(
      (
        await t.readDoc('node_updates', t.recordId)
      ).getObject<RecordAttributes>().fields,
      now
    );
  const restore = (entry: HistoryEntry) =>
    t.edit(t.editor, 0, (record) => {
      if (entry.kind === 'field') writeCell(record.fields, now, entry.before);
    });
  await restore(entries[1]!);
  expect(await read()).toMatchObject({ original: 'about 90' });
  await restore(entries[2]!);
  expect(await read()).toMatchObject({ text: '1300', original: null });
  await restore(entries[3]!);
  expect(await read()).toMatchObject({ text: null, original: null });
  expect(shorten((await t.list()).entries).slice(0, 3)).toEqual([
    ['field', 1300, null, t.editor.id],
    ['field', 'about 90', 1300, t.editor.id],
    ['field', 1500, 'about 90', t.editor.id],
  ]);
});

it('gives back the values of rows and people as they were', async () => {
  const cast = field('relation', 'Cast', { databaseId: 'other' });
  const artist = field('collaborator', 'Artist');
  const t = await setUp([cast, artist]);
  const ids = (...value: string[]): FieldValue => ({
    type: 'string_array',
    value,
  });
  await t.set(t.owner, 90 * minute, cast, ids('hero', 'rival'));
  await t.set(t.owner, 80 * minute, artist, ids(t.editor.id));
  await t.set(t.editor, 70 * minute, cast, ids('rival'));
  await t.set(t.editor, 60 * minute, artist, null);
  const { entries } = await t.list();
  expect(shorten(entries).map((entry) => entry[1])).toEqual([
    [t.editor.id],
    ['hero', 'rival'],
    null,
    null,
  ]);
  await t.edit(t.owner, 0, (record) => {
    for (const entry of entries.slice(0, 2))
      if (entry.kind === 'field')
        writeCell(
          record.fields,
          entry.fieldId === cast.id ? cast : artist,
          entry.before
        );
  });
  const doc = await t.readDoc('node_updates', t.recordId);
  expect(doc.getObject<RecordAttributes>().fields).toEqual({
    [cast.id]: ids('hero', 'rival'),
    [artist.id]: ids(t.editor.id),
  });
});

it('leaves out what is older than 30 days and columns that are gone', async () => {
  const note = field('text', 'Note');
  const gone = field('text', 'Gone');
  const t = await setUp([note]);
  await t.set(t.editor, 5 * minute, note, text('old'));
  // Nor do those from before it was kept when the server got them.
  await sql`update node_updates
    set created_at = now() - interval '31 days', received_at = null
    where node_id = ${t.recordId}`.execute(database);
  await t.set(t.editor, 4 * minute, gone, text('gone'));
  await t.set(t.editor, 3 * minute, note, text('new'));
  expect(shorten((await t.list()).entries)).toEqual([
    ['field', 'old', 'new', t.editor.id],
  ]);
});

it('puts back only the paragraphs one change was about', async () => {
  const t = await setUp();
  await t.createBody();
  await t.write(t.editor, (blocks) => {
    blocks.one!.content = [
      { type: 'text', text: 'rewritten', marks: [{ type: 'bold' }] },
    ];
    delete blocks.two;
    blocks.new = line('new', t.recordId, 'a2', 'added');
  });
  await t.passTime();
  await t.write(t.owner, (blocks) => {
    blocks.later = line('later', t.recordId, 'a3', 'by somebody else');
  });

  const [newest, entry] = await t.bodies();
  expect(shorten([newest!, entry!])).toEqual([
    ['body', 1, [t.owner.id]],
    ['body', 3, [t.editor.id]],
  ]);
  const { from, to } = entry!.range;
  const details = await t.request(
    t.editor,
    `change-history/${t.recordId}/body?from=${from}&to=${to}`
  );
  expect(details.json<HistoryBodyResponse>().changes).toEqual([
    {
      id: 'one',
      kind: 'changed',
      before: { type: 'paragraph', text: 'first' },
      after: { type: 'paragraph', text: 'rewritten' },
    },
    {
      id: 'new',
      kind: 'added',
      before: null,
      after: { type: 'paragraph', text: 'added' },
    },
    {
      id: 'two',
      kind: 'removed',
      before: { type: 'paragraph', text: 'second' },
      after: null,
    },
  ]);

  expect((await t.restoreBody(entry!)).statusCode).toBe(200);
  expect(await t.body()).toEqual(['first', 'second', 'by somebody else']);

  // Less than five minutes later there is a way back all the same.
  const [undo] = await t.bodies();
  expect(shorten([undo!])).toEqual([['body', 3, [t.editor.id]]]);
  expect((await t.restoreBody(undo!)).statusCode).toBe(200);
  expect(await t.body()).toEqual(['rewritten', 'added', 'by somebody else']);
});

it('keeps what others write while a body is restored', async () => {
  const t = await setUp();
  await t.createBody();
  await t.write(t.editor, (blocks) => {
    blocks.one!.content = [{ type: 'text', text: 'rewritten' }];
  });
  const [entry] = await t.bodies();
  // Written after the list was read, less than five minutes after the change.
  await t.write(t.owner, (blocks) => {
    blocks.three = line('three', t.recordId, 'a2', 'since the list');
  });
  // On a device that does not know of the restore, and at the same moment.
  const offline = await t.prepareBody(t.owner, (blocks) => {
    blocks.four = line('four', t.recordId, 'a3', 'offline');
  });
  const during = await Promise.all(
    [0, 1, 2, 3].map((at) =>
      t.prepareBody(t.owner, (blocks) => {
        blocks[`at${at}`] = line(`at${at}`, t.recordId, `a${5 + at}`, `${at}`);
      })
    )
  );
  const [restored] = await Promise.all([
    t.restoreBody(entry!),
    ...during.map((send) => send()),
  ]);
  expect(restored!.statusCode, restored!.body).toBe(200);
  await offline();
  expect(await t.body()).toEqual([
    'first',
    'second',
    'since the list',
    'offline',
    ...['0', '1', '2', '3'],
  ]);
});

it('restores beside two boxes that were moved into each other', async () => {
  const t = await setUp();
  await t.createBody();
  await t.write(t.editor, (blocks) => {
    for (const id of ['c', 'd']) {
      blocks[id] = {
        id,
        type: 'blockquote',
        parentId: t.recordId,
        index: `a${id}`,
      };
      blocks[`in-${id}`] = line(`in-${id}`, id, `b${id}`, `in ${id}`);
    }
  });
  const moves = [
    await t.prepareBody(t.editor, (blocks) => {
      blocks.c!.parentId = 'd';
    }),
    await t.prepareBody(t.owner, (blocks) => {
      blocks.d!.parentId = 'c';
    }),
  ];
  for (const send of moves) await send();
  await t.passTime();
  await t.write(t.owner, (blocks) => {
    blocks.one!.content = [{ type: 'text', text: 'rewritten' }];
  });
  const [entry] = await t.bodies();
  expect((await t.restoreBody(entry!)).statusCode).toBe(200);
  expect(await t.body()).toEqual(['first', 'second', '', '', 'in c', 'in d']);
});

it.each(['page', 'record'])('does not write into a locked %s', async (type) => {
  const t = await setUp();
  const pageId =
    type === 'record'
      ? t.recordId
      : await t.add(IdType.Page, {
          type: 'page',
          name: 'Rules',
          parentId: t.spaceId,
        });
  await t.createBody(pageId);
  await t.write(
    t.editor,
    (blocks) => {
      delete blocks.two;
    },
    pageId
  );
  await t.edit<NodeAttributes>(
    t.editor,
    0,
    (page) => {
      if (page.type === 'page' || page.type === 'record') page.locked = true;
    },
    pageId
  );
  const [entry] = await t.bodies(pageId);
  const response = await t.restoreBody(entry!, t.editor, pageId);
  expect(response.statusCode).toBe(409);
  expect(await t.body(pageId)).toEqual(['first']);
});

it('stays the same when updates are merged or numbered again', async () => {
  const note = field('text', 'Note');
  const t = await setUp([note]);
  await t.set(t.owner, 9 * minute, note, text('a'));
  await t.set(t.owner, 8 * minute, note, text('ab'));
  await t.createBody();
  await sql`update node_updates
    set created_at = created_at - interval '40 days', received_at = null
    where node_id = ${t.recordId}`.execute(database);
  await sql`update document_updates
    set created_at = created_at - interval '40 days', received_at = null
    where document_id = ${t.recordId}`.execute(database);
  await t.set(t.editor, 5 * 60 * minute, note, text('abc'));
  await t.set(t.owner, 270 * minute, note, text('abcd'));
  await t.write(t.editor, (blocks) => {
    delete blocks.two;
  });
  await t.passTime();
  await t.write(t.owner, (blocks) => {
    delete blocks.one;
  });
  const count = async () => {
    const { rows } = await sql<{ count: string }>`
      select count(*) from node_updates where node_id = ${t.recordId}
    `.execute(database);
    return Number(rows[0]!.count);
  };
  const expected = [
    ['body', 1, [t.owner.id]],
    ['body', 1, [t.editor.id]],
    ['field', 'abc', 'abcd', t.owner.id],
    ['field', 'ab', 'abc', t.editor.id],
  ];
  expect(shorten((await t.list()).entries)).toEqual(expected);

  await mergeUpdates(t.recordId, async () => {
    const all = await count();
    await nodeUpdatesMergeHandler({ type: 'node.updates.merge' });
    await documentUpdatesMergeHandler({ type: 'document.updates.merge' });
    // Those of 40 days ago are one now, and the others are left.
    expect(await count()).toBeLessThan(all);
    expect(shorten((await t.list()).entries)).toEqual(expected);

    // Once they are old enough, the job comes back to those it left.
    await sql`update node_updates
      set created_at = created_at - interval '40 days', received_at = null
      where node_id = ${t.recordId}`.execute(database);
    const left = await count();
    await nodeUpdatesMergeHandler({ type: 'node.updates.merge' });
    expect(await count()).toBeLessThan(left);
  });

  // A move to another Space and the way out of the archive do this.
  await database
    .transaction()
    .execute((trx) => renewHistory(trx, [t.recordId], t.spaceId));
  const moved = await t.bodies();
  expect(shorten(moved)).toEqual(expected.slice(0, 2));
  expect((await t.restoreBody(moved[1]!)).statusCode).toBe(200);
  expect(await t.body()).toEqual(['second']);
});

it('forgets copies of a body after 30 days', async () => {
  const t = await setUp();
  await t.createBody();
  await t.write(t.editor, (blocks) => {
    delete blocks.two;
  });
  await t.passTime(29 * day);
  await t.write(t.editor, (blocks) => {
    delete blocks.one;
  });
  const [recent, older] = await t.bodies();
  expect(older).toBeDefined();
  await t.passTime(2 * day);
  expect(await t.bodies()).toEqual([
    expect.objectContaining({ range: recent!.range }),
  ]);
  expect((await t.restoreBody(older!)).statusCode).toBe(200);

  await expireDocumentHistory();
  const stored = await database
    .selectFrom('document_history')
    .select('revision')
    .where('document_id', '=', t.recordId)
    .execute();
  expect(stored.map(({ revision }) => revision)).not.toContain(
    older!.range.from
  );
});

it('keeps what was lost when two wrote in one paragraph', async () => {
  // Which of the two stays is up to chance, so both have to do.
  for (let run = 0; run < 4; run += 1) {
    const t = await setUp();
    await t.createBody();
    const sends = [
      (await t.openDevice(t.owner))((blocks) => {
        blocks.one!.content = say('first, by the owner');
      }),
      (await t.openDevice(t.editor))((blocks) => {
        blocks.one!.content = say('by the editor: first');
      }),
    ];
    for (const send of sends) await send();
    const wrote = ['first, by the owner', 'by the editor: first'];
    const [kept] = await t.body();
    const gone = wrote.find((value) => value !== kept)!;
    expect(wrote).toContain(kept);
    // Others write on in it.
    const now = run % 2 ? `${kept}!` : kept!;
    if (run % 2)
      await t.write(t.owner, (blocks) => {
        blocks.one!.content = say(now);
      });

    const [lost, ...others] = await t.lostBodies();
    expect(others).toEqual([]);
    expect(lost).toMatchObject({
      changes: 1,
      userIds: [gone === wrote[0] ? t.owner.id : t.editor.id],
    });
    expect(await t.details(lost!)).toEqual([
      {
        id: 'one',
        kind: 'changed',
        before: { type: 'paragraph', text: 'first' },
        after: { type: 'paragraph', text: gone },
      },
    ]);

    // It comes back below, and only once.
    expect((await t.restoreBody(lost!)).statusCode).toBe(200);
    expect(await t.body()).toEqual([now, gone, 'second']);
    expect((await t.restoreBody(lost!)).statusCode).toBe(200);
    expect(await t.body()).toEqual([now, gone, 'second']);
    expect(await t.lostBodies()).toEqual([]);
  }
});

it('keeps what was written in a paragraph another had deleted', async () => {
  const t = await setUp();
  await t.createBody();
  const device = await t.openDevice(t.editor);
  await (
    await t.openDevice(t.owner)
  )((blocks) => {
    delete blocks.two;
  })();
  await device((blocks) => {
    blocks.two!.content = say('second and');
  })();
  await device((blocks) => {
    blocks.two!.content = say('second and more');
  })();
  // What somebody takes away themselves is not lost.
  await device((blocks) => {
    blocks.own = line('own', t.recordId, 'a3', 'thought better of it');
  })();
  await device((blocks) => {
    delete blocks.own;
  })();
  expect(await t.body()).toEqual(['first']);
  await t.write(t.owner, (blocks) => {
    blocks.one!.content = say('first, later');
  });

  const lost = await t.lostBodies();
  expect(shorten(lost)).toEqual([['lost-body', 1, [t.editor.id]]]);
  expect(await t.details(lost[0]!)).toMatchObject([
    { id: 'two', after: { text: 'second and more' } },
  ]);
  expect((await t.restoreBody(lost[0]!)).statusCode).toBe(200);
  expect(await t.body()).toEqual(['first, later', 'second and more']);
});

it('lists the value and the title that lost, once', async () => {
  const note = field('text', 'Note');
  const take = field('number', 'Take');
  for (let run = 0; run < 4; run += 1) {
    const t = await setUp([note, take]);
    const write = (person: Person, name: string, value: number) =>
      t.prepare<RecordAttributes>(person, minute, (record) => {
        record.name = name;
        record.fields[note.id] = text(`note ${name}`);
        record.fields[take.id] = { type: 'number', value };
      });
    const sends = [await write(t.owner, 'x', 1), await write(t.editor, 'y', 2)];
    for (const send of sends) await send();
    const { entries } = await t.list();
    const written = entries
      .filter(({ kind }) => !kind.endsWith('body'))
      .map((entry) => shorten([entry])[0]![2])
      .sort();
    expect(written).toEqual([1, 2, 'note x', 'note y', 'x', 'y']);
  }
});

it('lists the text of a cell that another one was kept over', async () => {
  const note = field('text', 'Note');
  const written = async (t: Awaited<ReturnType<typeof setUp>>) =>
    shorten((await t.list()).entries).flatMap(([, ...values]) => values);
  // Which of two edits made at once stays is up to chance.
  for (let run = 0; run < 4; run += 1) {
    const t = await setUp([note]);
    await t.set(t.owner, minute, note, text('mine'));
    const write = (person: Person, value: string) =>
      t.prepare<RecordAttributes>(person, 0, ({ fields }) => {
        fields[note.id] = text(value);
      });
    const sends = [
      await write(t.editor, 'theirs'),
      await write(t.owner, 'mine goes on'),
    ];
    for (const send of run % 2 ? sends.reverse() : sends) await send();
    expect(await written(t)).toEqual(
      expect.arrayContaining(['theirs', 'mine goes on'])
    );
  }
  // The other one had arrived when this one was kept over it.
  const t = await setUp([note]);
  await t.set(t.owner, minute, note, text('mine'));
  await t.set(t.editor, minute, note, text('theirs'));
  await t.set(t.owner, 0, note, text('mine goes on'));
  expect(await written(t)).toEqual(
    expect.arrayContaining(['theirs', 'mine goes on'])
  );
});

it('lists what one person lost on two devices', async () => {
  const note = field('text', 'Note');
  for (let run = 0; run < 4; run += 1) {
    const t = await setUp([note]);
    const write = (value: string) =>
      t.prepare<RecordAttributes>(t.editor, minute, ({ fields }) => {
        fields[note.id] = text(value);
      });
    const sends = [await write('on the phone'), await write('at the desk')];
    for (const send of sends) await send();
    const written = shorten((await t.list()).entries).map(([, , to]) => to);
    expect(written.sort()).toEqual(['at the desk', 'on the phone']);
  }
});

it('lists an edit whose base is missing until the base arrives', async () => {
  const t = await setUp();
  await t.createBody();
  const device = await t.openDevice(t.editor);
  const base = device((blocks) => {
    blocks.three = line('three', t.recordId, 'a2', 'third');
  });
  const next = device((blocks) => {
    blocks.three!.content = say('third goes on');
  });
  await next();
  // Others are not held up by it.
  await (
    await t.openDevice(t.owner)
  )((blocks) => {
    blocks.one!.content = say('first, changed');
  })();
  expect(await t.body()).toEqual(['first, changed', 'second']);
  const [lost] = await t.lostBodies();
  expect((await t.details(lost!))[0]!.after!.text).toContain('goes on');

  await base();
  expect(await t.body()).toEqual(['first, changed', 'second', 'third goes on']);
  expect(await t.lostBodies()).toEqual([]);
  expect((await t.restoreBody(lost!)).statusCode).toBe(404);
});

it('puts the words back when their paragraph cannot be told', async () => {
  const t = await setUp();
  await t.createBody();
  const device = await t.openDevice(t.editor);
  device((blocks) => {
    blocks.three = line('three', t.recordId, 'a2', 'x');
  });
  await device((blocks) => {
    blocks.three!.content = say('xabc');
  })();
  const [lost] = await t.lostBodies();
  expect((await t.restoreBody(lost!)).statusCode).toBe(200);
  const written = await t.body();
  expect(written.slice(0, 2)).toEqual(['first', 'second']);
  expect(written[2]).toContain('abc');
  expect((await t.restoreBody(lost!)).statusCode).toBe(200);
  expect(await t.body()).toEqual(written);
});

it('lists a value whose column cannot be told without its base', async () => {
  const note = field('text', 'Note');
  const t = await setUp([note]);
  const doc = await t.readDoc('node_updates', t.recordId);
  const write = (value: string) => {
    const record = doc.getObject<RecordAttributes>();
    record.fields[note.id] = text(value);
    return doc.update(getNodeModel('record').attributesSchema, record)!;
  };
  const [base, next] = [write('sky'), write('sky and sea')];
  await t.sendValues(t.editor, next);
  expect(shorten((await t.list()).entries)).toEqual([
    ['lost-text', 'sky and sea', t.editor.id],
  ]);
  await t.sendValues(t.editor, base);
  expect(shorten((await t.list()).entries)).toEqual([
    ['field', null, 'sky and sea', t.editor.id],
  ]);
});

const single = (type: 'string' | 'number' | 'boolean', values: unknown[]) =>
  values.map((value) => ({ type, value }) as FieldValue);
const several = (values: string[]) =>
  values.map(
    (value): FieldValue => ({
      type: 'string_array',
      value: [value, 'both'],
    })
  );
/** A column of every kind, with what it held, and what two people wrote. */
const cells = (
  [
    ['text', ['base', 'theirs', 'mine'].map(text)],
    ['number', single('number', [1, 2, 0])],
    // Of two values, one was not there yet.
    ['boolean', [null, ...single('boolean', [true, false])]],
    ['url', single('string', ['https://a.test', 'https://b.test', 'c.test'])],
    ['email', single('string', ['a@a.test', 'b@a.test', 'c@a.test'])],
    ['phone', single('string', ['1', '2', '3'])],
    ['date', single('string', ['2026-01-01', '2026-01-02', '2026-01-03'])],
    ['select', single('string', ['base', 'theirs', 'mine'])],
    ['multi_select', several(['base', 'theirs', 'mine'])],
    ['collaborator', several(['base', 'theirs', 'mine'])],
    ['relation', several(['base', 'theirs', 'mine'])],
  ] as const
).map(([type, values]) => ({ column: field(type, type), values }));

type Wrote = 0 | 1 | 2;
const fillIn = (record: RecordAttributes, wrote: Wrote) => {
  for (const { column, values } of cells) {
    const value = values[wrote];
    if (value) record.fields[column.id] = value;
  }
};
/** The newest value of each column in the entries of one kind. */
const cellsOf = (entries: HistoryEntry[], kind: HistoryEntry['kind']) =>
  Object.assign(
    {},
    ...entries
      .toReversed()
      .map((entry) =>
        entry.kind === kind && entry.kind.endsWith('field') && entry.after
          ? entry.after
          : {}
      )
  ) as Record<string, FieldValue>;
const written = (wrote: Wrote) =>
  Object.fromEntries(
    cells.flatMap(({ column, values }) =>
      values[wrote] ? [[column.id, values[wrote]]] : []
    )
  );
const recordSchema = getNodeModel('record').attributesSchema;

/** An edit on a device that has seen no more than `seen`. */
const editOn = (
  seen: Uint8Array,
  change: (record: RecordAttributes) => void
): Uint8Array => {
  const doc = new YDoc(seen);
  const record = doc.getObject<RecordAttributes>();
  change(record);
  return doc.update(recordSchema, record)!;
};
/** The same, but one that is not kept beside another one made at once. */
const editThatLoses = (
  seen: Uint8Array,
  other: Uint8Array,
  id: string,
  change: (record: RecordAttributes) => void
): Uint8Array => {
  for (;;) {
    const data = editOn(seen, change);
    const cell = (updates: Uint8Array[]) =>
      new YDoc(updates).getObject<RecordAttributes>().fields[id];
    // Which of the two stays is up to chance.
    if (
      JSON.stringify(cell([seen, other, data])) ===
      JSON.stringify(cell([seen, other]))
    )
      return data;
  }
};
/** Makes one update of all that was written since the row was made. */
const mergeValues = async (id: string) => {
  await sql`update node_updates
    set created_at = created_at - interval '40 days', received_at = null
    where node_id = ${id}`.execute(database);
  await mergeUpdates(id, () =>
    nodeUpdatesMergeHandler({ type: 'node.updates.merge' })
  );
  const { rows } = await sql`select id from node_updates
    where node_id = ${id}`.execute(database);
  expect(rows).toHaveLength(2);
};

it.each([false, true])(
  'lists a lost value of every kind of column, with what it was made on merged: %s',
  async (isMerged) => {
    const t = await setUp(cells.map(({ column }) => column));
    await t.edit<RecordAttributes>(t.owner, minute, (row) => fillIn(row, 0));
    const seen = (await t.readDoc('node_updates', t.recordId)).getState();
    const theirs = editOn(seen, (row) => fillIn(row, 1));
    const mine = editThatLoses(seen, theirs, cells[0]!.column.id, (row) =>
      fillIn(row, 2)
    );
    await t.sendValues(t.owner, theirs);
    if (isMerged) await mergeValues(t.recordId);
    await t.sendValues(t.editor, mine);

    const row = await t.readDoc('node_updates', t.recordId);
    expect(row.getObject<RecordAttributes>().fields).toEqual(written(1));
    const { entries } = await t.list();
    expect(cellsOf(entries, 'lost-field')).toEqual(written(2));
    expect(entries.filter(({ kind }) => kind === 'lost-field')).toHaveLength(
      cells.length
    );
  }
);

it('lists a value that arrives before what it was written on', async () => {
  const empty = field('text', 'Empty');
  const t = await setUp([...cells.map(({ column }) => column), empty]);
  await t.edit<RecordAttributes>(t.owner, minute, (row) => fillIn(row, 0));
  const device = await t.readDoc('node_updates', t.recordId);
  const write = (change: (row: RecordAttributes) => void) => {
    const row = device.getObject<RecordAttributes>();
    change(row);
    return device.update(recordSchema, row)!;
  };
  const title = write((row) => {
    row.name = 'cut_020';
  });
  const values = write((row) => {
    fillIn(row, 2);
    row.fields[empty.id] = text('first');
  });
  const all = { ...written(2), [empty.id]: text('first') };

  await t.sendValues(t.editor, values);
  expect(cellsOf((await t.list()).entries, 'lost-field')).toEqual(all);

  await t.sendValues(t.editor, title);
  const row = await t.readDoc('node_updates', t.recordId);
  expect(row.getObject()).toMatchObject({ name: 'cut_020', fields: all });
  const { entries } = await t.list();
  expect(entries.filter(({ kind }) => kind.startsWith('lost'))).toEqual([]);
  expect(cellsOf(entries, 'field')).toMatchObject(all);
});

it('lists a value lost before the type of its column changed', async () => {
  const price = field('text', 'Price');
  const t = await setUp([price]);
  await t.set(t.owner, minute, price, text('10'));
  const seen = (await t.readDoc('node_updates', t.recordId)).getState();
  const theirs = editOn(seen, ({ fields }) => {
    fields[price.id] = text('30');
  });
  const [mine, note] = ['20', 'about 20'].map((value) =>
    editThatLoses(seen, theirs, price.id, ({ fields }) => {
      fields[price.id] = text(value);
    })
  );
  await t.sendValues(t.owner, theirs);
  await mergeValues(t.recordId);
  const started = await t.request(t.owner, 'field-changes/start', {
    databaseId: t.databaseId,
    fieldId: price.id,
    type: 'number',
  });
  expect(started.statusCode, started.body).toBe(200);
  for (let job = jobs.shift(); job; job = jobs.shift())
    await runFieldChange(job);
  await t.sendValues(t.editor, mine!);
  await t.sendValues(t.owner, note!);
  const lost = (await t.list()).entries.flatMap((entry) =>
    entry.kind === 'lost-field' ? Object.values(entry.after) : []
  );
  // What the new type cannot hold is shown as it was.
  expect(lost).toHaveLength(2);
  expect(lost).toEqual(
    expect.arrayContaining([{ type: 'number', value: 20 }, text('about 20')])
  );
});

it('counts the 30 days from when an edit arrived', async () => {
  const note = field('text', 'Note');
  const t = await setUp([note]);
  await t.createBody();
  const device = await t.openDevice(t.editor);
  const written = device((blocks) => {
    blocks.two!.content = say('second, from a long trip');
  }, 40 * day);
  const value = await t.prepare<RecordAttributes>(
    t.editor,
    40 * day,
    ({ fields }) => {
      fields[note.id] = text('from a long trip');
    }
  );
  const early = await t.prepare<RecordAttributes>(
    t.editor,
    41 * day,
    (record) => {
      record.name = 'cut_020';
    }
  );
  await (
    await t.openDevice(t.owner)
  )((blocks) => {
    delete blocks.two;
  })();
  await early();
  await value();
  await written();

  const read = async () => shorten((await t.list()).entries).slice(-3);
  const expected = [
    ['field', null, 'from a long trip', t.editor.id],
    ['lost-body', 1, [t.editor.id]],
    ['name', 'cut_010', 'cut_020', t.editor.id],
  ];
  const sorted = (rows: unknown[]) => rows.map((row) => String(row)).sort();
  expect(sorted(await read())).toEqual(sorted(expected));
  const count = async () =>
    (await t.readDoc('node_updates', t.recordId)) &&
    (
      await database
        .selectFrom('node_updates')
        .select('id')
        .where('node_id', '=', t.recordId)
        .execute()
    ).length;
  const all = await count();
  await mergeUpdates(t.recordId, async () => {
    await nodeUpdatesMergeHandler({ type: 'node.updates.merge' });
    await documentUpdatesMergeHandler({ type: 'document.updates.merge' });
  });
  expect(await count()).toBe(all);
  expect(sorted(await read())).toEqual(sorted(expected));
});

it('lists what is lost to updates that are one by now', async () => {
  const t = await setUp();
  await t.createBody();
  const device = await t.openDevice(t.editor);
  const other = await t.openDevice(t.owner);
  await other((blocks) => {
    blocks.one!.content = say('first, changed');
  })();
  await other((blocks) => {
    delete blocks.two;
  })();
  await sql`update document_updates
    set created_at = created_at - interval '40 days', received_at = null
    where document_id = ${t.recordId}`.execute(database);
  await mergeUpdates(t.recordId, () =>
    documentUpdatesMergeHandler({ type: 'document.updates.merge' })
  );
  const { rows } = await sql`select id from document_updates
    where document_id = ${t.recordId}`.execute(database);
  expect(rows).toHaveLength(1);

  await device((blocks) => {
    blocks.two!.content = say('written offline');
  })();
  const [lost] = await t.lostBodies();
  expect((await t.details(lost!)).map(({ after }) => after?.text)).toEqual([
    expect.stringContaining('written offline'),
  ]);
  expect((await t.restoreBody(lost!)).statusCode).toBe(200);
  expect((await t.body()).join()).toContain('written offline');
});

it('shows what was written and gone within one entry', async () => {
  const long = (letter: string, length = 150) => letter.repeat(length);
  for (const [name, end] of [
    ['emptied', {}],
    ['replaced', { new: long('n', 900) }],
  ] as [string, Record<string, string>][]) {
    const t = await setUp();
    await t.createBody();
    await t.passTime();
    for (const [at, id] of ['p', 'q', 'r'].entries())
      await t.write(t.editor, (blocks) => {
        blocks[id] = line(id, t.recordId, `a${at + 2}`, long(id));
      });
    await t.write(t.owner, (blocks) => {
      for (const id of Object.keys(blocks)) delete blocks[id];
      for (const [id, value] of Object.entries(end))
        blocks[id] = line(id, t.recordId, 'a0', value);
    });

    const [taken, wrote, ...others] = await t.bodies();
    expect(others, name).toEqual([]);
    expect(shorten([taken!, wrote!]), name).toEqual([
      ['body', 5 + Object.keys(end).length, [t.owner.id]],
      ['body', 3, [t.editor.id]],
    ]);
    expect(
      (await t.details(taken!)).map((change) => change.before?.text)
    ).toEqual(
      expect.arrayContaining(['first', 'second', long('p'), long('r')])
    );
    expect((await t.restoreBody(taken!)).statusCode).toBe(200);
    expect(await t.body()).toEqual([
      'first',
      'second',
      long('p'),
      long('q'),
      long('r'),
    ]);
  }
});

it('shows a value that arrives after the type of its column changed', async () => {
  const price = field('text', 'Price');
  const t = await setUp([price]);
  await t.set(t.owner, 90 * minute, price, text('10'));
  const late = await t.prepare<RecordAttributes>(
    t.editor,
    80 * minute,
    ({ fields }) => {
      fields[price.id] = text('20');
    }
  );
  const later = await t.prepare<RecordAttributes>(
    t.owner,
    70 * minute,
    ({ fields }) => {
      fields[price.id] = text('30');
    }
  );
  const started = await t.request(t.owner, 'field-changes/start', {
    databaseId: t.databaseId,
    fieldId: price.id,
    type: 'number',
  });
  expect(started.statusCode, started.body).toBe(200);
  for (let job = jobs.shift(); job; job = jobs.shift())
    await runFieldChange(job);
  await late();
  await later();
  // Which of the two stays is up to chance, the other one is listed as lost.
  const written = shorten((await t.list()).entries).map(([, , to]) => to);
  expect(written.sort()).toEqual([10, 20, 30]);
});
