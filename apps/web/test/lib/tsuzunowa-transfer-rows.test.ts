/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';

import { mapContentsToBlocks } from '@colanode/client/lib';
import {
  generateId,
  IdType,
  type DatabaseAttributes,
  type FieldAttributes,
  type RecordAttributes,
} from '@colanode/core';
import { applyTransfer } from '@colanode/ui/lib/transfer/apply';
import { findLocalNodes, matchPeople } from '@colanode/ui/lib/transfer/client';
import { countMissingColumns } from '@colanode/ui/lib/transfer/messages';
import {
  outsideReferences,
  planTransfer,
} from '@colanode/ui/lib/transfer/plan';
import { readTransfer } from '@colanode/ui/lib/transfer/read';

import { TransferWorkspace } from '../helpers/transfer-workspace';

const alice = { id: generateId(IdType.User), name: 'Alice', email: 'a@x.test' };

const column = (
  name: string,
  type: FieldAttributes['type'],
  index: string,
  options?: string[],
  extra = {}
) => {
  const id = generateId(IdType.Field);
  return {
    id,
    name,
    type,
    index,
    ...(options && {
      options: Object.fromEntries(
        options.map((option, position) => {
          const optionId = generateId(IdType.SelectOption);
          return [
            optionId,
            { id: optionId, name: option, color: 'red', index: `a${position}` },
          ];
        })
      ),
    }),
    ...extra,
  } as FieldAttributes;
};
const byId = (fields: FieldAttributes[]) =>
  Object.fromEntries(fields.map((field) => [field.id, field]));
const option = (field: FieldAttributes, name: string) =>
  Object.values(('options' in field && field.options) || {}).find(
    (item) => item.name === name
  )?.id;

const buildSource = () => {
  const source = new TransferWorkspace('old', 'https://old.test', [alice]);
  const stage = column('Stage', 'select', 'a0', ['Ready', 'Waiting', 'Unused']);
  const tags = column('Tags', 'multi_select', 'a1', ['Day', 'Night']);
  const frames = column('Frames', 'number', 'a2');
  const memo = column('Memo', 'text', 'a3');
  const owner = column('Owner', 'collaborator', 'a4');
  const next = column('Next', 'relation', 'a5');
  const database = source.create(IdType.Database, {
    type: 'database',
    parentId: 'space',
    name: 'Shots',
    fields: {},
  });
  const fields = [
    stage,
    tags,
    frames,
    memo,
    owner,
    { ...next, databaseId: database } as FieldAttributes,
  ];
  source.nodes.set(database, {
    ...(source.nodes.get(database) as DatabaseAttributes),
    fields: byId(fields),
  });
  source.create(IdType.DatabaseView, {
    type: 'database_view',
    parentId: database,
    name: 'All',
    layout: 'table',
    index: 'a0',
  });
  const rows = ['010', '020', '030'].map((name) =>
    source.create(IdType.Record, {
      type: 'record',
      parentId: database,
      databaseId: database,
      name,
      fields: {},
    })
  );
  const [one, two, three] = rows as [string, string, string];
  const set = (id: string, values: RecordAttributes['fields']) =>
    source.nodes.set(id, {
      ...(source.nodes.get(id) as RecordAttributes),
      fields: values,
    });
  set(one, {
    [stage.id]: { type: 'string', value: option(stage, 'Ready')! },
    [tags.id]: {
      type: 'string_array',
      value: [option(tags, 'Day')!, option(tags, 'Night')!],
    },
    [frames.id]: { type: 'number', value: 48 },
    [memo.id]: { type: 'text', value: 'First' },
    [owner.id]: { type: 'string_array', value: [alice.id] },
    [next.id]: { type: 'string_array', value: [three, two] },
  });
  set(three, {
    [stage.id]: { type: 'string', value: option(stage, 'Waiting')! },
    [frames.id]: { type: 'number', value: 96 },
  });
  const page = source.create(IdType.Page, {
    type: 'page',
    parentId: one,
    name: 'Notes on 010',
  });
  const image = source.addFile(one, 'still.png', 'image bytes');
  source.setBody(
    one,
    mapContentsToBlocks(
      one,
      [
        {
          type: 'paragraph',
          attrs: { id: generateId(IdType.Block) },
          content: [{ type: 'text', text: 'Body of 010' }],
        },
        { type: 'page', attrs: { id: page } },
        { type: 'file', attrs: { id: image } },
      ],
      new Map()
    )
  );
  return { source, database, one, two, three };
};

const importRows = async (
  target: TransferWorkspace,
  bytes: Uint8Array,
  into?: {
    id: string;
    addOptions?: boolean;
    /** The column to use, by the id of the one in the file. */
    columns?: Map<string, string>;
    /** What happens between looking at the preview and starting. */
    meanwhile?: () => void;
    signal?: AbortSignal;
  }
) => {
  target.connect();
  const archive = readTransfer(bytes);
  const { manifest } = archive;
  const found = await findLocalNodes('me', outsideReferences(manifest));
  const plan = planTransfer(manifest, {
    parentId: 'space',
    workspaceId: target.id,
    people: matchPeople(manifest.people, target.people),
    existing: new Set(found.map((node) => node.id)),
    ...(into && {
      into: {
        id: into.id,
        fields: (target.nodes.get(into.id) as DatabaseAttributes).fields,
        addOptions: into.addOptions ?? false,
        columns: into.columns,
      },
    }),
  });
  into?.meanwhile?.();
  const result = await applyTransfer(archive, plan, {
    userId: 'me',
    accountId: 'account',
    signal: into?.signal,
  });
  return { plan, result, manifest };
};

const row = (workspace: TransferWorkspace, database: string, name: string) =>
  workspace
    .children(database, 'record')
    .map(({ id, attributes }) => ({
      id,
      ...(attributes as RecordAttributes),
    }))
    .find((item) => item.name === name)!;

describe('exporting the selected rows', () => {
  it('holds those rows with what is in them, and all columns', async () => {
    const { source, database, one, two, three } = buildSource();
    const { bytes, draft } = await source.export(database, false, [three, one]);
    expect(draft.manifest.nodes.map((node) => node.name)).toEqual([
      'Shots',
      '010',
      'Notes on 010',
      '030',
    ]);
    // The row that was not chosen is only named, because a relation needs it.
    expect(draft.manifest.outside).toEqual([
      { id: two, name: '020', kind: 'record' },
    ]);

    const target = new TransferWorkspace('new', 'https://new.test', [alice]);
    const { result } = await importRows(target, bytes);
    expect(result.failures).toEqual([]);
    expect(result.created).toEqual({
      pages: 1,
      databases: 1,
      rows: 2,
      files: 1,
    });
    const { fields } = target.nodes.get(result.rootId!) as DatabaseAttributes;
    const copy = row(target, result.rootId!, '010');
    const value = (name: string) =>
      copy.fields[
        Object.values(fields).find((field) => field.name === name)!.id
      ]?.value;
    expect(value('Next')).toEqual([row(target, result.rootId!, '030').id]);
    expect(value('Next (not linked)')).toBe('020');
    expect(JSON.stringify(target.bodies.get(copy.id))).toContain('Body of 010');
  });

  it('is only for databases', async () => {
    const { source, one } = buildSource();
    await expect(source.export(one, false, [one])).rejects.toThrow(
      'only be exported from a database'
    );
  });
});

describe('adding rows to a database that is there', () => {
  const buildTarget = () => {
    const target = new TransferWorkspace('new', 'https://new.test');
    const fields = [
      column('Memo', 'text', 'a0'),
      column(' Stage ', 'select', 'a1', ['Ready', 'Done']),
      column('Tags', 'multi_select', 'a2', ['Day']),
      column('Frames', 'text', 'a3'),
      column('Owner', 'collaborator', 'a4'),
      column('Only here', 'text', 'a5'),
    ];
    const database = target.create(IdType.Database, {
      type: 'database',
      parentId: 'space',
      name: 'Mine',
      fields: byId(fields),
      metadata: { 'notion.id': 'kept' },
    });
    const old = target.create(IdType.Record, {
      type: 'record',
      parentId: database,
      databaseId: database,
      name: '010',
      fields: { [fields[0]!.id]: { type: 'text', value: 'Mine already' } },
    });
    return { target, database, old, fields };
  };

  it('fills matching columns, names the others and changes nothing else', async () => {
    const { source, database, one, three } = buildSource();
    const { bytes } = await source.export(database, false, [one, three]);
    const { target, database: mine, old, fields } = buildTarget();
    const before = structuredClone(target.nodes.get(mine));
    const oldRow = structuredClone(target.nodes.get(old));
    const { plan, result } = await importRows(target, bytes, { id: mine });

    expect(result.failures).toEqual([]);
    expect(result.rootId).toBe(mine);
    expect(result.created).toEqual({
      pages: 1,
      databases: 0,
      rows: 2,
      files: 1,
    });
    expect(target.nodes.get(mine)).toEqual(before);
    expect(target.nodes.get(old)).toEqual(oldRow);
    expect(target.children(mine, 'database_view')).toEqual([]);
    expect(countMissingColumns(plan.notes)).toEqual([
      { name: 'Frames', rows: 2 },
      { name: 'Next', rows: 1 },
    ]);
    const added = target
      .children(mine, 'record')
      .filter(({ id }) => id !== old)
      .map(({ attributes }) => attributes as RecordAttributes);
    const [memo, stage, tags] = fields as [
      FieldAttributes,
      FieldAttributes,
      FieldAttributes,
    ];
    expect(added.map((item) => item.fields)).toEqual([
      {
        [memo.id]: { type: 'text', value: 'First' },
        [stage.id]: { type: 'string', value: option(stage, 'Ready') },
        [tags.id]: { type: 'string_array', value: [option(tags, 'Day')] },
      },
      {},
    ]);
    const left = plan.notes.map(({ code, detail }) => `${code} ${detail}`);
    expect(left).toContain('option-not-here Stage: Waiting');
    expect(left).toContain('option-not-here Tags: Night');
    expect(left).toContain('person-left-out Owner: Alice');
  });

  it('adds the options the rows use when that was asked for', async () => {
    const { source, database, one, three } = buildSource();
    const { bytes } = await source.export(database, false, [one, three]);
    const { target, database: mine, fields } = buildTarget();
    const { plan } = await importRows(target, bytes, {
      id: mine,
      addOptions: true,
    });
    const after = target.nodes.get(mine) as DatabaseAttributes;
    const stage = after.fields[fields[1]!.id]!;
    expect(
      Object.values(('options' in stage && stage.options) || {}).map(
        (item) => item.name
      )
    ).toEqual(['Ready', 'Done', 'Waiting']);
    expect(row(target, mine, '030').fields[stage.id]?.value).toBe(
      option(stage, 'Waiting')
    );
    expect(plan.notes.map((note) => note.code)).not.toContain(
      'option-not-here'
    );
    expect(Object.keys(after.fields)).toEqual(fields.map((field) => field.id));
  });

  it('writes no row when the options could not be added', async () => {
    const { source, database, three } = buildSource();
    const { bytes } = await source.export(database, false, [three]);
    const { target, database: mine } = buildTarget();
    target.refuse = (input) =>
      input.type === 'database.options.add' ? 'Not allowed.' : undefined;
    const count = target.nodes.size;
    await expect(
      importRows(target, bytes, { id: mine, addOptions: true })
    ).rejects.toThrow('Not allowed.');
    expect(target.nodes.size).toBe(count);
  });

  it('keeps relations inside the same database', async () => {
    const { source, database, one, two, three } = buildSource();
    const { bytes } = await source.export(database, false, [one, three]);
    const { plan } = await importRows(source, bytes, { id: database });
    expect(plan.notes).toEqual([]);
    const copies = source
      .children(database, 'record')
      .filter(({ id }) => ![one, two, three].includes(id));
    expect(copies).toHaveLength(2);
    const values = (copies[0]!.attributes as RecordAttributes).fields;
    expect(Object.values(values).at(-1)?.value).toEqual([copies[1]!.id, two]);
  });

  it('refuses a file that holds a page', async () => {
    const { source } = buildSource();
    const page = source.create(IdType.Page, {
      type: 'page',
      parentId: 'space',
      name: 'Page',
    });
    const { bytes } = await source.export(page);
    const { target, database } = buildTarget();
    await expect(importRows(target, bytes, { id: database })).rejects.toThrow(
      'holds a page'
    );
  });
});

describe('names that more than one column or option has', () => {
  type Values = Record<string, string | string[]>;
  const build = (
    workspace: TransferWorkspace,
    fields: FieldAttributes[],
    rows: Values[] = []
  ) => {
    const database = workspace.create(IdType.Database, {
      type: 'database',
      parentId: 'space',
      name: 'Shots',
      fields: byId(fields),
    });
    rows.forEach((values, position) =>
      workspace.create(IdType.Record, {
        type: 'record',
        parentId: database,
        databaseId: database,
        name: `row ${position}`,
        fields: Object.fromEntries(
          Object.entries(values).map(([id, value]) => [
            id,
            Array.isArray(value)
              ? { type: 'string_array', value }
              : {
                  type: id in byText ? 'text' : 'string',
                  value,
                },
          ])
        ) as RecordAttributes['fields'],
      })
    );
    return database;
  };
  const byText: Record<string, true> = {};
  const textColumn = (name: string, index: string) => {
    const made = column(name, 'text', index);
    byText[made.id] = true;
    return made;
  };
  const start = async (
    fields: FieldAttributes[],
    rows: Values[],
    mine: FieldAttributes[]
  ) => {
    const source = new TransferWorkspace('old', 'https://old.test');
    const { bytes } = await source.export(build(source, fields, rows));
    const target = new TransferWorkspace('new', 'https://new.test');
    const database = build(target, mine);
    const valuesOf = (name = 'row 0') => row(target, database, name).fields;
    const stored = () => target.nodes.get(database) as DatabaseAttributes;
    const change = (alter: (fields: Record<string, any>) => void) => {
      const next = structuredClone(stored());
      alter(next.fields);
      target.nodes.set(database, next);
    };
    return { bytes, target, database, valuesOf, stored, change };
  };
  const codes = (plan: { notes: { code: string; detail?: string }[] }) =>
    plan.notes.map(({ code, detail }) => `${code} ${detail}`);

  it('leaves a value out when two columns here could take it', async () => {
    const memo = textColumn('Memo', 'a0');
    const mine = [textColumn('Memo', 'a0'), textColumn('Memo ', 'a1')];
    const made = await start([memo], [{ [memo.id]: 'Hello' }], mine);
    const { plan } = await importRows(made.target, made.bytes, {
      id: made.database,
    });
    expect(made.valuesOf()).toEqual({});
    expect(codes(plan)).toEqual(['column-ambiguous Memo']);
    expect(plan.into!.ambiguous).toEqual([
      expect.objectContaining({
        id: memo.id,
        name: 'Memo',
        candidates: mine.map(({ id }) => expect.objectContaining({ id })),
        chosen: null,
      }),
    ]);
  });

  it('fills the column that was chosen', async () => {
    const memo = textColumn('Memo', 'a0');
    const mine = [textColumn('Memo', 'a0'), textColumn('Memo', 'a1')];
    const made = await start([memo], [{ [memo.id]: 'Hello' }], mine);
    const { plan } = await importRows(made.target, made.bytes, {
      id: made.database,
      columns: new Map([[memo.id, mine[1]!.id]]),
    });
    expect(made.valuesOf()).toEqual({
      [mine[1]!.id]: { type: 'text', value: 'Hello' },
    });
    expect(plan.notes).toEqual([]);
  });

  it('takes no choice of a column with another name or type', async () => {
    const memo = textColumn('Memo', 'a0');
    const other = textColumn('Other', 'a2');
    const mine = [textColumn('Memo', 'a0'), textColumn('Memo', 'a1'), other];
    const made = await start([memo], [{ [memo.id]: 'Hello' }], mine);
    await importRows(made.target, made.bytes, {
      id: made.database,
      columns: new Map([[memo.id, other.id]]),
    });
    expect(made.valuesOf()).toEqual({});
  });

  it('leaves values out when two columns of the file have the name', async () => {
    const file = [textColumn('Memo', 'a0'), textColumn('Memo', 'a1')];
    const [first, second] = file as [FieldAttributes, FieldAttributes];
    const mine = textColumn('Memo', 'a0');
    const rows = [{ [first.id]: 'One', [second.id]: 'Two' }];
    const made = await start(file, rows, [mine]);
    const { plan } = await importRows(made.target, made.bytes, {
      id: made.database,
    });
    expect(made.valuesOf()).toEqual({});
    expect(codes(plan)).toEqual([
      'column-ambiguous Memo',
      'column-ambiguous Memo',
    ]);

    // One column takes one of them, also when both are sent there.
    const both = await start(file, rows, [mine]);
    await importRows(both.target, both.bytes, {
      id: both.database,
      columns: new Map([
        [second.id, mine.id],
        [first.id, mine.id],
      ]),
    });
    expect(both.valuesOf()).toEqual({
      [mine.id]: { type: 'text', value: 'One' },
    });
  });

  it('knows its own columns and options by id, whatever they are called', async () => {
    const source = new TransferWorkspace('old', 'https://old.test');
    const memos = [textColumn('Memo', 'a0'), textColumn('Memo', 'a1')];
    const stage = column('Stage', 'select', 'a2', ['Ready', 'Ready']);
    const chosen = Object.keys(('options' in stage && stage.options) || {})[1]!;
    const database = build(
      source,
      [...memos, stage],
      [{ [memos[1]!.id]: 'Second', [stage.id]: chosen }]
    );
    const { bytes } = await source.export(database);
    const before = source.children(database, 'record')[0]!;
    const { plan } = await importRows(source, bytes, { id: database });
    expect(plan.notes).toEqual([]);
    const copy = source
      .children(database, 'record')
      .find(({ id }) => id !== before.id)!;
    expect((copy.attributes as RecordAttributes).fields).toEqual(
      (before.attributes as RecordAttributes).fields
    );
  });

  it('leaves out an option that two options here could be', async () => {
    const stage = column('Stage', 'multi_select', 'a0', ['Ready', 'Done']);
    const mine = column('Stage', 'multi_select', 'a0', [
      'Ready',
      'Ready',
      'Done',
    ]);
    const made = await start(
      [stage],
      [{ [stage.id]: [option(stage, 'Ready')!, option(stage, 'Done')!] }],
      [mine]
    );
    const { plan } = await importRows(made.target, made.bytes, {
      id: made.database,
      addOptions: true,
    });
    expect(made.valuesOf()[mine.id]?.value).toEqual([option(mine, 'Done')]);
    expect(codes(plan)).toEqual(['option-ambiguous Stage: Ready']);
    expect(plan.into!.options).toEqual({});
  });

  it('neither fills nor adds an option the file has twice', async () => {
    const stage = column('Stage', 'select', 'a0', ['New', 'New']);
    const [first] = Object.keys(('options' in stage && stage.options) || {});
    const mine = column('Stage', 'select', 'a0', ['Done']);
    const made = await start([stage], [{ [stage.id]: first! }], [mine]);
    const { plan } = await importRows(made.target, made.bytes, {
      id: made.database,
      addOptions: true,
    });
    expect(made.valuesOf()).toEqual({});
    expect(codes(plan)).toEqual(['option-ambiguous Stage: New']);
    expect(plan.into!.options).toEqual({});
  });

  describe('when the import is stopped', () => {
    const stage = column('Stage', 'select', 'a0', ['Waiting']);
    const waiting = { [stage.id]: option(stage, 'Waiting')! };
    const begin = () =>
      start(
        [stage],
        [waiting, waiting],
        [column('Stage', 'select', 'a0', ['Ready', 'Done'])]
      );

    // Read 1 comes before the options are added, read 2 before the first row
    // and read 3 before the second one.
    it.each([
      ['before it starts', 0, 0],
      ['while the columns are first read', 1, 0],
      ['while they are read again before the second row', 3, 1],
    ])('writes nothing more: %s', async (_, stopAt, rows) => {
      const made = await begin();
      const before = structuredClone(made.stored());
      const controller = new AbortController();
      let mutations: { mock: { calls: unknown[][] } } | undefined;
      const { result } = await importRows(made.target, made.bytes, {
        id: made.database,
        addOptions: true,
        signal: controller.signal,
        meanwhile: () => {
          if (stopAt === 0) controller.abort();
          const colanode = window.colanode as any;
          mutations = colanode.executeMutation;
          mutations!.mock.calls.length = 0;
          const read = colanode.executeQuery;
          let reads = 0;
          colanode.executeQuery = async (input: unknown) => {
            const answer = await read(input);
            if (++reads === stopAt) controller.abort();
            return answer;
          };
        },
      });

      expect(made.target.children(made.database)).toHaveLength(rows);
      expect(result.created.rows).toBe(rows);
      expect(result.notTried).toBe(2 - rows);
      expect(result.failures).toEqual([]);
      if (rows === 0) {
        expect(made.stored()).toEqual(before);
        expect(mutations!.mock.calls).toEqual([]);
      }
    });
  });

  describe('when the columns change after the preview', () => {
    const memo = textColumn('Memo', 'a0');
    const stage = column('Stage', 'select', 'a1', ['Ready', 'Waiting']);
    const rows = [0, 1, 2].map((number) => ({
      [memo.id]: `text ${number}`,
      [stage.id]: option(stage, 'Waiting')!,
    }));
    const myMemo = textColumn('Memo', 'a0');
    const myStage = column('Stage', 'select', 'a1', ['Ready']);
    const begin = () => start([memo, stage], rows, [myMemo, myStage]);

    it.each<[string, (fields: Record<string, any>) => void]>([
      ['renamed', (fields) => (fields[myMemo.id].name = 'Remarks')],
      ['of another type', (fields) => (fields[myMemo.id].type = 'url')],
      ['deleted', (fields) => delete fields[myMemo.id]],
      [
        'no longer the only one',
        (fields) => {
          const twin = textColumn('Memo', 'a5');
          fields[twin.id] = twin;
        },
      ],
      [
        'given the option meanwhile',
        (fields) => {
          fields[myStage.id].options.w = {
            id: 'w',
            name: 'Waiting',
            color: 'red',
            index: 'a9',
          };
        },
      ],
    ])('writes nothing: a column is %s', async (_, alter) => {
      const made = await begin();
      await expect(
        importRows(made.target, made.bytes, {
          id: made.database,
          addOptions: true,
          meanwhile: () => made.change(alter),
        })
      ).rejects.toThrow(/columns.*changed/i);
      expect(made.target.children(made.database)).toEqual([]);
      const { options } = made.stored().fields[myStage.id] as any;
      expect(options).not.toHaveProperty(option(stage, 'Waiting')!);
    });

    it('goes on when something else about the database changed', async () => {
      const made = await begin();
      const { result } = await importRows(made.target, made.bytes, {
        id: made.database,
        addOptions: true,
        meanwhile: () =>
          made.change((fields) => {
            const extra = textColumn('Extra', 'a7');
            fields[extra.id] = extra;
            fields[myMemo.id].index = 'a8';
          }),
      });
      expect(result.created.rows).toBe(3);
      expect(made.valuesOf()[myMemo.id]?.value).toBe('text 0');
      expect(made.stored().fields[myMemo.id]!.index).toBe('a8');
    });

    it('adds options without undoing what someone else changes just then', async () => {
      const made = await begin();
      // Already stored, but not yet read when the options are sent.
      made.target.refuse = (input) => {
        if (
          input.type === 'node.update' ||
          input.type === 'database.options.add'
        )
          made.change((fields) => {
            fields[myMemo.id].index = 'aZ';
            fields[myStage.id].options.d = {
              id: 'd',
              name: 'Done',
              color: 'blue',
              index: 'a5',
            };
          });
        return undefined;
      };
      await importRows(made.target, made.bytes, {
        id: made.database,
        addOptions: true,
      });
      const { fields } = made.stored();
      expect(fields[myMemo.id]!.index).toBe('aZ');
      const names = Object.values((fields[myStage.id] as any).options)
        .sort((a: any, b: any) => (a.index < b.index ? -1 : 1))
        .map((item: any) => item.name);
      expect(names).toEqual(['Ready', 'Done', 'Waiting']);
    });

    it('stops before the next row, and says how far it came', async () => {
      const made = await begin();
      let created = 0;
      made.target.refuse = (input) => {
        if (input.type === 'node.create' && ++created === 2)
          queueMicrotask(() =>
            made.change((fields) => (fields[myMemo.id].name = 'Remarks'))
          );
        return undefined;
      };
      const { result } = await importRows(made.target, made.bytes, {
        id: made.database,
      });
      expect(result.created.rows).toBe(2);
      expect(result.notTried).toBe(1);
      expect(result.stopped).toMatch(/columns.*changed/i);
    });
  });
});
