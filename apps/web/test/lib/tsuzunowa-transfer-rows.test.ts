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
  into?: { id: string; addOptions?: boolean }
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
      },
    }),
  });
  const result = await applyTransfer(archive, plan, {
    userId: 'me',
    accountId: 'account',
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
      input.type === 'node.update' ? 'Not allowed.' : undefined;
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
