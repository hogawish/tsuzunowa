/* eslint-disable @typescript-eslint/no-explicit-any */
import type { JSONContent } from '@tiptap/core';
import { strToU8, unzipSync, zipSync, strFromU8 } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  boardColumnOrderKey,
  buildEditorContent,
  mapContentsToBlocks,
} from '@colanode/client/lib';
import {
  databaseViewAttributesSchema,
  fieldAttributesSchema,
  generateId,
  IdType,
  readFieldCell,
  type DatabaseAttributes,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type NodeAttributes,
  type RecordAttributes,
  type RollupFieldAttributes,
} from '@colanode/core';
import { applyTransfer } from '@colanode/ui/lib/transfer/apply';
import { findLocalNodes, matchPeople } from '@colanode/ui/lib/transfer/client';
import { getDocumentSchema } from '@colanode/ui/lib/transfer/document-schema';
import type { TransferManifest } from '@colanode/ui/lib/transfer/format';
import { summarizeNotes } from '@colanode/ui/lib/transfer/messages';
import {
  outsideReferences,
  planTransfer,
  previewBodies,
} from '@colanode/ui/lib/transfer/plan';
import { readTransfer } from '@colanode/ui/lib/transfer/read';

import { canonical, TransferWorkspace } from '../helpers/transfer-workspace';

const alice = { id: generateId(IdType.User), name: 'Alice', email: 'a@x.test' };
const bob = { id: generateId(IdType.User), name: 'Bob', email: 'b@x.test' };
const emoji = generateId(IdType.EmojiSkin);
const icon = generateId(IdType.Icon);

const text = (value: string, ...marks: JSONContent['marks'] & object) => ({
  type: 'text',
  text: value,
  ...(marks.length > 0 && { marks }),
});
const block = (
  type: string,
  content?: JSONContent[],
  attrs: Record<string, unknown> = {}
): JSONContent => ({
  type,
  attrs: { id: generateId(IdType.Block), ...attrs },
  ...(content && { content }),
});
const paragraph = (value: string, attrs = {}) =>
  block('paragraph', [text(value)], attrs);

const setContent = (
  workspace: TransferWorkspace,
  id: string,
  content: JSONContent[]
) => workspace.setBody(id, mapContentsToBlocks(id, content, new Map()));

const fieldTypes = fieldAttributesSchema.options.map(
  (option) => option.shape.type.value
);
const layouts = databaseViewAttributesSchema.shape.layout.options;

/** One of everything a page and a database can hold. */
const buildSource = () => {
  const source = new TransferWorkspace(
    generateId(IdType.Workspace),
    'https://old.example.test',
    [alice, bob]
  );
  const uploaded = generateId(IdType.Avatar);
  source.icons.set(uploaded, strToU8('\u0089PNG picture'));
  const root = source.create(IdType.Page, {
    type: 'page',
    parentId: 'space',
    name: 'Handbook',
    avatar: emoji,
  });
  const child = source.create(IdType.Page, {
    type: 'page',
    parentId: root,
    name: 'Child',
    avatar: uploaded,
  });
  const second = source.create(IdType.Page, {
    type: 'page',
    parentId: root,
    name: 'Second child',
  });
  const folder = source.create(IdType.Folder, {
    type: 'folder',
    parentId: root,
    name: 'Drawings',
  });
  source.addFile(folder, 'plan.txt', 'floor plan');

  const fields = Object.fromEntries(
    fieldTypes.map((type, position) => {
      const id = generateId(IdType.Field);
      const options = ['Red', 'Green'].map((name, index) => ({
        id: generateId(IdType.SelectOption),
        name,
        color: name.toLowerCase(),
        index: `a${index}`,
      }));
      return [
        type,
        {
          id,
          type,
          name: `The ${type}`,
          index: `a${String.fromCharCode(65 + position)}`,
          ...((type === 'select' || type === 'multi_select') && {
            options: Object.fromEntries(options.map((o) => [o.id, o])),
          }),
        } as FieldAttributes,
      ];
    })
  ) as Record<FieldAttributes['type'], FieldAttributes>;
  const optionIds = (field: FieldAttributes) =>
    'options' in field ? Object.keys(field.options!) : [];
  const [red, green] = optionIds(fields.select);
  const many = optionIds(fields.multi_select);

  const other = source.create(IdType.Database, {
    type: 'database',
    parentId: child,
    name: 'People',
    fields: {},
  });
  const otherRow = source.create(IdType.Record, {
    type: 'record',
    parentId: other,
    databaseId: other,
    name: 'Related',
    fields: {},
  });
  source.create(IdType.DatabaseView, {
    type: 'database_view',
    parentId: other,
    name: 'All',
    layout: 'table',
    index: 'a0',
  });

  const database = source.create(IdType.Database, {
    type: 'database',
    parentId: root,
    name: 'Tasks',
    avatar: icon,
    locked: true,
    nameField: { name: 'Task' },
    fields: Object.fromEntries(
      Object.values(fields).map((field) => [
        field.id,
        field.type === 'relation' ? { ...field, databaseId: other } : field,
      ])
    ),
  });
  const rows = ['One', 'Two', 'Three'].map((name) =>
    source.create(IdType.Record, {
      type: 'record',
      parentId: database,
      databaseId: database,
      name,
      fields: {},
    })
  );
  const [one, two, three] = rows as [string, string, string];
  const cover = source.addFile(one, 'cover.png', 'cover bytes', {
    mimeType: 'image/png',
    subtype: 'image',
  });
  source.nodes.set(one, {
    ...(source.nodes.get(one) as RecordAttributes),
    avatar: emoji,
    locked: true,
    coverFileId: cover,
    fields: {
      [fields.boolean.id]: { type: 'boolean', value: true },
      [fields.collaborator.id]: { type: 'string_array', value: [alice.id] },
      [fields.date.id]: { type: 'string', value: '2026-05-01T00:00:00.000Z' },
      [fields.email.id]: { type: 'string', value: 'someone@x.test' },
      [fields.multi_select.id]: { type: 'string_array', value: many },
      [fields.number.id]: { type: 'number', value: 12.5 },
      [fields.phone.id]: { type: 'string', value: '000' },
      [fields.relation.id]: { type: 'string_array', value: [otherRow] },
      [fields.select.id]: { type: 'string', value: green! },
      [fields.text.id]: { type: 'text', value: 'Some text' },
      [fields.url.id]: { type: 'string', value: 'https://x.test/' },
    },
  });
  const subpage = source.create(IdType.Page, {
    type: 'page',
    parentId: one,
    name: 'Page in a row',
    locked: true,
  });
  setContent(source, one, [
    paragraph('Row body'),
    { type: 'page', attrs: { id: subpage } },
  ]);

  const view = (name: string, attributes: Partial<DatabaseViewAttributes>) =>
    source.create(IdType.DatabaseView, {
      type: 'database_view',
      parentId: database,
      name,
      layout: 'table',
      index: `a${source.children(database, 'database_view').length}`,
      ...attributes,
    });
  const by = <T extends { id: string }>(...items: T[]) =>
    Object.fromEntries(items.map((item) => [item.id, item]));
  const filter = (
    field: string,
    operator: string,
    value: string | string[] | null
  ) => ({
    id: generateId(IdType.ViewFilter),
    type: 'field' as const,
    fieldId: field,
    operator,
    value,
  });
  view('Table', {
    avatar: icon,
    fields: by(
      { id: fields.text.id, width: 320, display: true, index: 'a5' },
      { id: fields.number.id, display: false }
    ),
    filters: by(
      filter(fields.select.id, 'is_in', [red!, green!]),
      filter(fields.collaborator.id, 'is_in', [alice.id]),
      filter(fields.created_by.id, 'is_in', [bob.id]),
      filter(fields.relation.id, 'is_in', [otherRow]),
      filter('name', 'contains', 'O'),
      {
        id: generateId(IdType.ViewFilter),
        type: 'group' as const,
        operator: 'or' as const,
        filters: [
          filter(fields.multi_select.id, 'is_in', [many[0]!]),
          filter(fields.text.id, 'is_empty', null),
        ],
      } as never
    ),
    sorts: by(
      { id: generateId(IdType.ViewSort), fieldId: 'name', direction: 'asc' },
      {
        id: generateId(IdType.ViewSort),
        fieldId: fields.number.id,
        direction: 'desc',
      }
    ),
    manualSort: true,
    manualRowOrder: [three, one, two],
    recordIds: [one, three],
    recordIdsEnabled: false,
    rowsPerPage: 25,
    nameWidth: 240,
  });
  view('Board', {
    layout: 'board',
    groupBy: fields.select.id,
    boardCardOrder: {
      [boardColumnOrderKey(fields.select.id, green!)]: [two, one],
      [boardColumnOrderKey(fields.select.id, null)]: [three],
    },
  });
  view('Calendar', { layout: 'calendar', groupBy: fields.date.id });
  view('Canvas', {
    layout: 'canvas',
    canvas: {
      positions: { [one]: { x: 10, y: 20 }, [two]: { x: 300, y: 20 } },
      connections: { edge: { source: one, target: two, label: 'then' } },
    },
  });
  view('Gallery', {
    layout: 'gallery',
    galleryCover: 'page-cover',
    galleryCoverSize: 'large',
    galleryCoverAspect: 'contain',
    galleryCardLayout: 'compact',
  });
  view('List', { layout: 'list' });
  view('Timeline', {
    timeline: {
      startFieldId: fields.date.id,
      endFieldId: fields.date.id,
      scale: 'week',
    },
  });
  const embedded = view('Embedded', { inline: true });

  const target = paragraph('Link target');
  setContent(source, child, [target]);
  const attachment = source.addFile(root, 'photo.png', 'photo bytes', {
    mimeType: 'image/png',
    subtype: 'image',
  });
  const link = (href: string) => ({ type: 'link', attrs: { href } });
  const cell = (type: string, value: string, attrs = {}) =>
    block(type, [paragraph(value)], { colspan: 1, rowspan: 1, ...attrs });
  setContent(source, root, [
    block('heading1', [text('Heading 1')], { textAlign: 'right' }),
    block('heading2', [text('Heading 2')], { blockBackground: 'blue' }),
    block('heading3', [text('Heading 3')]),
    block('paragraph', [
      text('bold', { type: 'bold' }),
      text('italic', { type: 'italic' }),
      text('underline', { type: 'underline' }),
      text('strike', { type: 'strike' }),
      text('code', { type: 'code' }),
      text('color', { type: 'color', attrs: { color: 'red' } }),
      text('highlight', { type: 'highlight', attrs: { highlight: 'yellow' } }),
      { type: 'hardBreak' },
      text('page', link(`/${source.id}/${child}`)),
      text('block', link(`/${source.id}/${child}#block=${target.attrs!.id}`)),
      text('web', link('https://x.test/a?b=c#d')),
    ]),
    paragraph('Nested', { indent: 2 }),
    paragraph('Centered', { textAlign: 'center' }),
    block('blockquote', [paragraph('Quote')]),
    block('blockquote', [paragraph('Container')], {
      container: true,
      icon: '💡',
      blockBackground: 'gray',
    }),
    block('blockquote', [paragraph('Pictured')], {
      container: true,
      icon: uploaded,
    }),
    block('bulletList', [block('listItem', [paragraph('Bullet')])]),
    block('orderedList', [block('listItem', [paragraph('Number')])], {
      start: 3,
    }),
    block('taskList', [
      block('taskItem', [paragraph('Done')], { checked: true }),
    ]),
    block('codeBlock', [text('const a = 1;')], { language: 'typescript' }),
    block('toggle', [paragraph('Toggle'), paragraph('Inside')], {
      headingLevel: 2,
    }),
    block('table', [
      block('tableRow', [cell('tableHeader', 'A', { colwidth: [120] })]),
      block('tableRow', [cell('tableCell', 'B', { align: 'right' })]),
    ]),
    block('columnList', [
      block('column', [paragraph('Left')], { width: 0.5 }),
      block('column', [paragraph('Right')], { width: 1.5 }),
    ]),
    block('horizontalRule'),
    { type: 'page', attrs: { id: child } },
    { type: 'folder', attrs: { id: folder } },
    { type: 'database', attrs: { id: database, inline: true } },
    block('database', undefined, {
      inline: true,
      sourceDatabaseId: database,
      sourceViewId: embedded,
    }),
    {
      type: 'file',
      attrs: { id: attachment, imageAlign: 'center', imageWidth: '50%' },
    },
  ]);
  return {
    source,
    root,
    child,
    second,
    folder,
    database,
    other,
    otherRow,
    rows,
    fields,
    attachment,
    embedded,
  };
};

const importInto = async (
  target: TransferWorkspace,
  bytes: Uint8Array,
  people?: Map<string, string | null>
) => {
  const calls = target.connect();
  const archive = readTransfer(bytes);
  const { manifest } = archive;
  const found = await findLocalNodes('me', outsideReferences(manifest));
  const plan = planTransfer(manifest, {
    parentId: 'space',
    workspaceId: target.id,
    people: people ?? matchPeople(manifest.people, target.people),
    existing: new Set(found.map((node) => node.id)),
  });
  const preview = previewBodies(plan);
  const result = await applyTransfer(archive, plan, {
    userId: 'me',
    accountId: 'account',
  });
  return { result, plan, preview, manifest, calls };
};

const emptyWorkspace = (
  people = [
    { ...alice, id: generateId(IdType.User) },
    { ...bob, id: generateId(IdType.User) },
  ]
) =>
  new TransferWorkspace(
    generateId(IdType.Workspace),
    'https://new.example.test',
    people
  );
const manifestOf = (bytes: Uint8Array): TransferManifest =>
  JSON.parse(strFromU8(unzipSync(bytes)['tsuzunowa.json']!));
const nodeNamed = (workspace: TransferWorkspace, name: string) =>
  [...workspace.nodes].find(
    ([, node]) => 'name' in node && node.name === name
  )! as [string, NodeAttributes];

describe('a file brought into another workspace', () => {
  let made: ReturnType<typeof buildSource>;
  beforeEach(() => {
    made = buildSource();
  });

  it('covers every block, mark, column type and view there is', async () => {
    const { bytes } = await made.source.export(made.root);
    const { nodes } = manifestOf(bytes);
    const blocks = nodes.flatMap((node) =>
      'body' in node ? (node.body ?? []) : []
    );
    const leaves = blocks.flatMap((item) => item.content ?? []);
    const schema = getDocumentSchema();
    expect(new Set([...blocks, ...leaves].map((item) => item.type))).toEqual(
      new Set(Object.keys(schema.nodes).filter((name) => name !== 'doc'))
    );
    expect(
      new Set(leaves.flatMap((leaf) => leaf.marks ?? []).map((m) => m.type))
    ).toEqual(new Set(Object.keys(schema.marks)));
    const tasks = nodes.find((node) => node.name === 'Tasks')!;
    if (tasks.kind !== 'database') throw new Error('Not a database.');
    expect(new Set(tasks.fields.map((field) => field.type))).toEqual(
      new Set(fieldTypes)
    );
    expect(new Set(tasks.views.map((view) => view.layout))).toEqual(
      new Set(layouts)
    );
  });

  it('keeps what a column was before its type was changed', async () => {
    const [was, now, option] = [
      generateId(IdType.Field),
      generateId(IdType.Field),
      generateId(IdType.SelectOption),
    ];
    const options = {
      [option]: { id: option, name: 'n/a', color: 'red', index: 'a0' },
    };
    const database = made.source.create(IdType.Database, {
      type: 'database',
      parentId: made.root,
      name: 'Prices',
      fields: {
        [now]: {
          id: now,
          type: 'number',
          name: 'Price',
          index: 'a0',
          previous: [{ id: was, type: 'select', options }],
        },
      },
    });
    made.source.create(IdType.Record, {
      type: 'record',
      parentId: database,
      databaseId: database,
      name: 'Unpriced',
      fields: { [was]: { type: 'string', value: option } },
    });
    const { bytes, notes } = await made.source.export(made.root);
    const target = emptyWorkspace();
    const { plan } = await importInto(target, bytes);
    expect([...notes, ...plan.notes]).toEqual([]);
    const [, prices] = nodeNamed(target, 'Prices');
    const [, row] = nodeNamed(target, 'Unpriced');
    const [field] = Object.values((prices as DatabaseAttributes).fields);
    const values = (row as RecordAttributes).fields;
    expect(readFieldCell(values, field!).original).toBe('n/a');
    expect(Object.keys(values)).not.toContain(was);
  });

  it('is written out again with the same content', async () => {
    const first = await made.source.export(made.root);
    const target = emptyWorkspace();
    const { result, plan, preview } = await importInto(target, first.bytes);
    expect(result.failures).toEqual([]);
    expect([
      ...first.notes,
      ...plan.notes,
      ...preview,
      ...result.notes,
    ]).toEqual([]);
    expect(result.created).toEqual({
      pages: 5,
      databases: 2,
      rows: 4,
      files: 3,
    });

    const second = await target.export(result.rootId!);
    const [before, after] = [manifestOf(first.bytes), manifestOf(second.bytes)];
    expect(canonical(after)).toEqual(canonical(before));
    for (const name of ['Tasks', 'One', 'Page in a row'])
      expect(nodeNamed(target, name)[1], name).toMatchObject({ locked: true });
    expect(nodeNamed(target, 'Two')[1]).not.toHaveProperty('locked');
    expect(after.nodes.map((node) => node.originId)).toEqual(
      before.nodes.map((node) => node.id)
    );

    const packed = (bytes: Uint8Array) => {
      const { 'tsuzunowa.json': _json, ...files } = unzipSync(bytes);
      return files;
    };
    expect(packed(second.bytes)).toEqual(packed(first.bytes));
  });

  it('shares no id with the original', async () => {
    const { bytes } = await made.source.export(made.root);
    const target = emptyWorkspace();
    await importInto(target, bytes);
    const used = JSON.stringify([
      [...target.nodes].map(([id, { metadata: _, ...node }]) => [id, node]),
      [...target.bodies],
    ]);
    const ids = manifestOf(bytes).nodes.flatMap((node) => [
      node.id,
      ...('body' in node ? (node.body ?? []).map((item) => item.id) : []),
      ...(node.kind === 'database'
        ? [...node.fields, ...node.views].map((item) => item.id)
        : []),
    ]);
    expect(ids.filter((id) => used.includes(id))).toEqual([]);
    expect(used).not.toContain(made.source.id);
  });

  it('makes a second copy and leaves the first alone', async () => {
    const { bytes } = await made.source.export(made.root);
    const target = emptyWorkspace();
    const first = await importInto(target, bytes);
    const before = structuredClone([...target.nodes]);
    const bodies = structuredClone([...target.bodies]);
    const second = await importInto(target, bytes);
    expect(second.result.rootId).not.toBe(first.result.rootId);
    expect([...target.nodes].slice(0, before.length)).toEqual(before);
    expect([...target.bodies].slice(0, bodies.length)).toEqual(bodies);
  });

  it('puts names in the file but email addresses only when asked', async () => {
    const plain = await made.source.export(made.root);
    const all = Object.values(unzipSync(plain.bytes))
      .map((part) => strFromU8(part))
      .join('');
    expect(all).toContain('Alice');
    expect(all).not.toContain(alice.email);
    const { bytes } = await made.source.export(made.root, true);
    expect(manifestOf(bytes).people).toContainEqual(alice);
  });
});

it('points a rollup and a formula at the new ids of the columns it reads', async () => {
  const source = new TransferWorkspace(
    generateId(IdType.Workspace),
    'https://old.example.test'
  );
  const root = source.create(IdType.Page, {
    type: 'page',
    parentId: 'space',
    name: 'Plan',
  });
  const [relation, hours, rollup, formula] = [1, 2, 3, 4].map(() =>
    generateId(IdType.Field)
  ) as [string, string, string, string];
  // Before the database it reads: neither order may matter.
  const projects = source.create(IdType.Database, {
    type: 'database',
    parentId: root,
    name: 'Projects',
    fields: {},
  });
  const tasks = source.create(IdType.Database, {
    type: 'database',
    parentId: root,
    name: 'Tasks',
    fields: {
      [hours]: { id: hours, type: 'number', name: 'Hours', index: 'a0' },
    },
  });
  Object.assign((source.nodes.get(projects) as DatabaseAttributes).fields, {
    [relation]: {
      id: relation,
      type: 'relation',
      name: 'Tasks',
      index: 'a0',
      databaseId: tasks,
    },
    [rollup]: {
      id: rollup,
      type: 'rollup',
      name: 'Total',
      index: 'a1',
      relationFieldId: relation,
      targetFieldId: hours,
      aggregation: 'sum',
    },
    [formula]: {
      id: formula,
      type: 'rollup',
      name: 'Label',
      index: 'a2',
      expression: `[name] & "[${rollup}]" & [${rollup}]`,
      resultType: 'text',
    },
  });
  const { bytes } = await source.export(root);
  const target = emptyWorkspace();
  await importInto(target, bytes);
  const [tasksId, newTasks] = nodeNamed(target, 'Tasks') as [
    string,
    DatabaseAttributes,
  ];
  const [, newProjects] = nodeNamed(target, 'Projects') as [
    string,
    DatabaseAttributes,
  ];
  const find = (name: string) =>
    Object.values(newProjects.fields).find(
      (field) => field.name === name
    ) as RollupFieldAttributes;
  const copy = find('Total');
  expect(newProjects.fields[copy.relationFieldId!]).toMatchObject({
    type: 'relation',
    databaseId: tasksId,
  });
  expect(newTasks.fields[copy.targetFieldId!]).toMatchObject({
    name: 'Hours',
  });
  expect(copy).toMatchObject({ aggregation: 'sum' });
  expect(copy.targetFieldId).not.toBe(hours);
  // Texts are left as they are, also one that looks like a field.
  expect(find('Label').expression).toBe(
    `[name] & "[${rollup}]" & [${copy.id}]`
  );
});

describe('what the file does not hold', () => {
  it('stays as names, links and notes in another workspace', async () => {
    const made = buildSource();
    const { source, database, other, otherRow, child, fields } = made;
    // Only the database goes, so its relation and people lead outside.
    const { bytes } = await source.export(database);
    const target = emptyWorkspace([]);
    const { result, plan } = await importInto(target, bytes);
    expect(result.failures).toEqual([]);

    const [, tasks] = nodeNamed(target, 'Tasks') as [
      string,
      DatabaseAttributes,
    ];
    const [, row] = nodeNamed(target, 'One') as [string, RecordAttributes];
    const read = (name: string) => {
      const field = Object.values(tasks.fields).find((f) => f.name === name)!;
      return row.fields[field.id]?.value;
    };
    expect(read('The relation (not linked)')).toBe('Related');
    expect(read('The collaborator (not linked)')).toBe('Alice');
    expect(read('The relation')).toBeUndefined();
    expect(read('The text')).toBe('Some text');
    const stored = JSON.stringify(
      [...target.nodes.values()].map(({ metadata: _, ...node }) => node)
    );
    for (const id of [other, otherRow, alice.id, bob.id])
      expect(stored).not.toContain(id);

    const codes = summarizeNotes(plan.notes).map((note) => note.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        'relation-without-database',
        'record-not-linked',
        'person-not-linked',
        'filter-changed',
        'inline-view-unused',
      ])
    );
    expect(fields.relation.name).toBe('The relation');
    expect(child).toBeTruthy();
  });

  it('keeps pointing at what is still there in the same workspace', async () => {
    const { source, database, other, otherRow, fields } = buildSource();
    const { bytes } = await source.export(database);
    const { result, plan } = await importInto(source, bytes);
    const copy = source.nodes.get(result.rootId!) as DatabaseAttributes;
    const relation = Object.values(copy.fields).find(
      (field) => field.type === 'relation'
    )!;
    expect(relation).toMatchObject({ databaseId: other });
    expect(Object.keys(copy.fields)).toHaveLength(fieldTypes.length);
    const row = source
      .children(result.rootId!, 'record')
      .map((item) => item.attributes as RecordAttributes)
      .find((item) => item.name === 'One')!;
    expect(row.fields[relation.id]?.value).toEqual([otherRow]);
    expect(
      plan.notes.filter((note) => note.code !== 'inline-view-unused')
    ).toEqual([]);
    expect(fields.relation.type).toBe('relation');
  });

  it('turns page blocks, databases and links into text that still says where', async () => {
    const source = buildSource();
    const page = source.source.create(IdType.Page, {
      type: 'page',
      parentId: 'space',
      name: 'Notes',
    });
    const outside = source.source;
    setContent(outside, page, [
      { type: 'page', attrs: { id: source.child } },
      block('database', undefined, {
        inline: true,
        sourceDatabaseId: source.database,
        sourceViewId: source.embedded,
      }),
      block('paragraph', [
        text('relative', {
          type: 'link',
          attrs: { href: `/${outside.id}/${source.child}` },
        }),
        text('absolute', {
          type: 'link',
          attrs: { href: `${outside.origin}/${outside.id}/${page}` },
        }),
        text('script', {
          type: 'link',
          attrs: { href: 'javascript:alert(1)' },
        }),
      ]),
      { type: 'file', attrs: { id: source.attachment } },
      block('tempFile'),
    ]);
    const { bytes, notes } = await outside.export(page);
    expect(notes.map((note) => note.code).sort()).toEqual([
      'file-unavailable',
      'unfinished-upload',
    ]);
    const target = emptyWorkspace();
    const { result, preview } = await importInto(target, bytes);
    const body = JSON.stringify(
      buildEditorContent(result.rootId!, target.bodies.get(result.rootId!))
    );
    const address = `${outside.origin}/${outside.id}`;
    expect(body).toContain(`${address}/${source.child}`);
    expect(body).toContain(`/${target.id}/${result.rootId}`);
    expect(body).toContain('Database not included: Tasks');
    expect(body).toContain('Attachment not included: photo.png');
    expect(body).not.toContain('javascript');
    expect(body).toContain('script');
    expect(preview.map((note) => note.code).sort()).toEqual([
      'database-outside',
      'file-missing',
      'file-missing',
      'link-outside',
      'link-unsafe',
      'page-outside',
    ]);
  });

  it('links people by id, email address or a name only one person has', () => {
    const users = [
      { id: 'u1', name: 'Alice', email: 'other@x.test' },
      { id: 'u2', name: 'Someone', email: 'B@x.test' },
      { id: 'u3', name: 'Twin', email: 't1@x.test' },
      { id: 'u4', name: 'Twin', email: 't2@x.test' },
    ];
    expect([
      ...matchPeople(
        [
          { id: 'old1', name: 'Alice' },
          { id: 'old2', name: 'Bob', email: 'b@x.test' },
          { id: 'old3', name: 'Twin' },
          { id: 'u4', name: 'Renamed' },
        ],
        users
      ).values(),
    ]).toEqual(['u1', 'u2', null, 'u4']);
  });
});

describe('an import that does not go through', () => {
  it('says which parts are missing and keeps the rest', async () => {
    const { source, root } = buildSource();
    const { bytes } = await source.export(root);
    const target = emptyWorkspace();
    const names = new Map(
      manifestOf(bytes).nodes.map((node) => [node.id, node.name])
    );
    target.refuse = (input) => {
      const attributes = input.attributes as NodeAttributes | undefined;
      if (input.type === 'file.create') return 'Storage is full.';
      const origin = attributes?.metadata?.['tsuzunowa.id'];
      if (input.type === 'node.create' && names.get(origin ?? '') === 'Child')
        return 'Refused.';
      return undefined;
    };
    const { result } = await importInto(target, bytes);
    expect(
      result.failures.map(({ part, name }) => [part, name]).sort()
    ).toEqual(
      [
        ['attachment', 'cover.png'],
        ['attachment', 'photo.png'],
        ['attachment', 'plan.txt'],
        ['inside', 'People'],
        ['inside', 'Related'],
        ['item', 'Child'],
      ].sort()
    );
    expect(nodeNamed(target, 'Second child')).toBeTruthy();
    const body = JSON.stringify(target.bodies.get(result.rootId!));
    expect(body).toContain('Attachment not included: photo.png');
  });

  it('stops where it is told to', async () => {
    const { source, root } = buildSource();
    const { bytes } = await source.export(root);
    const target = emptyWorkspace();
    target.connect();
    const archive = readTransfer(bytes);
    const plan = planTransfer(archive.manifest, {
      parentId: 'space',
      workspaceId: target.id,
      people: new Map(),
      existing: new Set(),
    });
    const controller = new AbortController();
    const result = await applyTransfer(archive, plan, {
      userId: 'me',
      accountId: 'account',
      signal: controller.signal,
      onProgress: (done) => done === 2 && controller.abort(),
    });
    expect(result.notTried).toBe(plan.items.length - 2);
  });

  it('carries on without an attachment that is gone', async () => {
    const { source, root, attachment } = buildSource();
    source.bytes.delete(attachment);
    const { bytes, notes } = await source.export(root);
    expect(notes).toMatchObject([
      { code: 'file-unavailable', detail: 'photo.png' },
    ]);
    const target = emptyWorkspace();
    const { result } = await importInto(target, bytes);
    expect(JSON.stringify(target.bodies.get(result.rootId!))).toContain(
      'Attachment not included: photo.png'
    );
  });

  it('leaves out attachments that may not be downloaded, even all of them', async () => {
    const { source, root } = buildSource();
    for (const id of source.bytes.keys()) source.refused.add(id);
    const { bytes, notes } = await source.export(root);
    expect(notes).toContainEqual(
      expect.objectContaining({ code: 'file-unavailable', detail: 'photo.png' })
    );
    // Older versions can still bring the file back.
    const { result } = await importInto(emptyWorkspace(), bytes);
    expect(result.rootId).toBeTruthy();
  });

  it('refuses to export more than one file holds', async () => {
    const { source, root } = buildSource();
    source.connect();
    const { collectTransfer } =
      await import('@colanode/ui/lib/transfer/collect');
    const collect = (limits: object) =>
      collectTransfer(root, {
        read: async (id) => source.read(id),
        findNodes: async () => [],
        findPeople: async () => [],
        source: { origin: source.origin, workspaceId: source.id },
        limits,
      });
    await expect(collect({ nodes: 3 })).rejects.toThrow('more than 3 pages');
    await expect(collect({ fileBytes: 5 })).rejects.toThrow('attachments come');
    await expect(collect({ depth: 2 })).rejects.toThrow('more than 2 levels');
  });
});

describe('a file that cannot be trusted', () => {
  const good = async () => {
    const { source, root } = buildSource();
    return (await source.export(root)).bytes;
  };
  const altered = async (
    change: (manifest: any, files: Record<string, Uint8Array>) => void
  ) => {
    const files = unzipSync(await good());
    const manifest = JSON.parse(strFromU8(files['tsuzunowa.json']!));
    change(manifest, files);
    if (files['tsuzunowa.json'])
      files['tsuzunowa.json'] = strToU8(JSON.stringify(manifest));
    return zipSync(files);
  };
  const page = (manifest: any, name: string) =>
    manifest.nodes.find((node: { name: string }) => node.name === name);

  it.each<[string, RegExp, Parameters<typeof altered>[0]]>([
    ['a newer format', /newer Tsuzunowa \(format 2\)/, (m) => (m.version = 2)],
    ['no format number', /cannot read format/, (m) => delete m.version],
    [
      'another kind of ZIP',
      /not a Tsuzunowa file/,
      (_, files) => {
        delete files['tsuzunowa.json'];
      },
    ],
    [
      'a path out of the archive',
      /does not belong/,
      (_, files) => {
        files['files/../../evil'] = strToU8('x');
      },
    ],
    [
      'a missing attachment',
      /missing/,
      (_, files) => {
        delete files['files/1'];
      },
    ],
    ['an attachment of another size', /another size/, (m) => m.files[0].size++],
    [
      'a page inside itself',
      /before the one it is in/,
      (m) => {
        const child = page(m, 'Child');
        child.parentId = child.id;
      },
    ],
    [
      'two pages with one id',
      /same id/,
      (m) => {
        page(m, 'Second child').id = page(m, 'Child').id;
      },
    ],
    [
      'blocks in a loop',
      /does not belong to its page/,
      (m) => {
        const { body } = page(m, 'Handbook');
        const quote = body.find((b: any) => b.type === 'blockquote');
        quote.parentId = body.find((b: any) => b.parentId === quote.id).id;
      },
    ],
    [
      'a row outside a database',
      /row is not in a database/,
      (m) => {
        page(m, 'One').parentId = m.nodes[0].id;
      },
    ],
    ['an id that is a path', /not valid/, (m) => (m.nodes[0].id = '../x')],
    [
      'a source that is a script',
      /not valid/,
      (m) => {
        m.source.origin = 'javascript:alert(1)';
      },
    ],
    [
      'an unknown column type',
      /not valid/,
      (m) => {
        page(m, 'Tasks').fields[0].type = 'formula';
      },
    ],
    [
      'an unknown view',
      /not valid/,
      (m) => {
        page(m, 'Tasks').views[0].layout = 'hologram';
      },
    ],
    [
      'coloured text in a code block',
      /Handbook.*Invalid content for node codeBlock/,
      (m) => {
        const { body } = page(m, 'Handbook');
        body.find((b: any) => b.type === 'codeBlock').content = [
          text('let a = 1;', { type: 'color', attrs: { color: 'red' } }),
        ];
      },
    ],
    [
      'inline code that is also bold',
      /Handbook.*Invalid collection of marks/,
      (m) => {
        page(m, 'Handbook').body[0].content = [
          text('x', { type: 'code' }, { type: 'bold' }),
        ];
      },
    ],
    [
      'a list item without its paragraph',
      /Handbook.*Invalid content for node listItem/,
      (m) => {
        const { body } = page(m, 'Handbook');
        const item = body.find((b: any) => b.type === 'listItem');
        body.find((b: any) => b.parentId === item.id).type = 'heading1';
      },
    ],
    [
      'a kind of block this version does not know',
      /Handbook.*futureBlock/,
      (m) => {
        page(m, 'Handbook').body[0].type = 'futureBlock';
      },
    ],
    [
      'text that no reader would see',
      /Handbook.*would not be shown/,
      (m) => {
        const { body } = page(m, 'Handbook');
        body.find((b: any) => b.type === 'bulletList').content = [
          text('hidden'),
        ];
      },
    ],
    [
      'a block below one that shows none',
      /Handbook.*would not be shown/,
      (m) => {
        const { body } = page(m, 'Handbook');
        body.push({
          id: generateId(IdType.Block),
          type: 'paragraph',
          parentId: body[0].id,
          index: 'a0',
          content: [text('hidden')],
        });
      },
    ],
    [
      'a body nested without end',
      /Handbook.*(too deep|Invalid content)/,
      (m) => {
        const { body, id } = page(m, 'Handbook');
        let parentId = id;
        for (let depth = 0; depth < 20_000; depth++) {
          const next = generateId(IdType.Block);
          body.push({ id: next, type: 'blockquote', parentId, index: 'z' });
          parentId = next;
        }
      },
    ],
  ])('is refused: %s', async (_, message, change) => {
    const bytes = await altered(change);
    expect(() => readTransfer(bytes)).toThrow(message);
  });

  it('is refused: names that reach into the program', async () => {
    const files = unzipSync(await good());
    const json = strFromU8(files['tsuzunowa.json']!);
    files['tsuzunowa.json'] = strToU8(
      json.replace('"attrs":{', '"attrs":{"__proto__":{"polluted":true},')
    );
    expect(() => readTransfer(zipSync(files))).toThrow(/not allowed/);
  });

  it('is refused: cut off half way', async () => {
    const bytes = await good();
    expect(() => readTransfer(bytes.slice(0, bytes.length / 2))).toThrow(
      /damaged/
    );
  });

  it('writes nothing when a body is refused', async () => {
    const bytes = await altered((m) => {
      page(m, 'Child').body = [
        {
          id: generateId(IdType.Block),
          type: 'codeBlock',
          parentId: page(m, 'Child').id,
          index: 'a0',
          content: [text('x', { type: 'color', attrs: { color: 'red' } })],
        },
      ];
    });
    const target = emptyWorkspace();
    await expect(importInto(target, bytes)).rejects.toThrow(/Child/);
    expect(target.nodes.size).toBe(0);
    expect(target.bodies.size).toBe(0);
  });
});

describe('a page that was stored against the rules of the editor', () => {
  const link = { type: 'link', attrs: { href: 'https://example.test/spec' } };
  const color = (name: string) => ({ type: 'color', attrs: { color: name } });
  const bold = { type: 'bold' };
  const code = { type: 'code' };

  /** Exports one page with this content and imports it somewhere else. */
  const carry = async (
    content: JSONContent[],
    alter?: (id: string, blocks: Record<string, any>) => void
  ) => {
    const source = new TransferWorkspace(
      generateId(IdType.Workspace),
      'https://old.example.test'
    );
    const id = source.create(IdType.Page, {
      type: 'page',
      parentId: 'space',
      name: 'Notes',
    });
    const blocks = mapContentsToBlocks(id, content, new Map());
    alter?.(id, blocks);
    source.setBody(id, blocks);
    const { bytes, notes } = await source.export(id);
    const target = emptyWorkspace();
    const { result } = await importInto(target, bytes);
    expect(result.failures).toEqual([]);
    const shown = buildEditorContent(
      result.rootId!,
      target.bodies.get(result.rootId!)!
    );
    getDocumentSchema().nodeFromJSON(shown).check();
    const bare = (node: JSONContent): JSONContent => {
      const { id: _id, ...attrs } = node.attrs ?? {};
      return {
        type: node.type,
        ...(node.text && { text: node.text }),
        ...(Object.keys(attrs).length > 0 && { attrs }),
        ...(node.marks && { marks: node.marks as any }),
        ...(node.content && { content: node.content.map(bare) }),
      };
    };
    return { notes, content: shown.content!.map(bare) };
  };
  const p = (...content: JSONContent[]) => ({ type: 'paragraph', content });

  it('leaves out the formatting a code block cannot have', async () => {
    const { content, notes } = await carry([
      block('codeBlock', [
        text('let a', color('red')),
        { type: 'hardBreak' },
        text('// spec', bold, link),
      ]),
    ]);
    expect(content).toEqual([
      {
        type: 'codeBlock',
        content: [text('let a\n// spec')],
      },
    ]);
    expect(notes.map(({ code, detail }) => [code, detail])).toEqual([
      ['formatting-left-out', undefined],
      ['formatting-left-out', 'https://example.test/spec'],
    ]);
  });

  it('keeps a link rather than the code style, as a Notion import does', async () => {
    const { content, notes } = await carry([
      block('paragraph', [
        text('plain code', code),
        text('bold code', bold, code),
        text('linked code', bold, code, link),
        text('two colours', color('red'), color('blue')),
        text('fine', bold, color('red')),
      ]),
    ]);
    expect(content).toEqual([
      p(
        text('plain codebold code', code),
        text('linked code', bold, link),
        text('two colours', color('blue')),
        text('fine', bold, color('red'))
      ),
    ]);
    expect(notes).toEqual([
      expect.objectContaining({ code: 'formatting-left-out', count: 2 }),
    ]);
  });

  it('completes a block that lacks a part, and changes no other', async () => {
    const { content, notes } = await carry([
      paragraph('before'),
      block('bulletList', [
        block('listItem', [block('heading1', [text('Head')])]),
      ]),
      block('columnList', [block('column', [paragraph('alone')])]),
      block('toggle'),
      paragraph('after'),
    ]);
    expect(content).toEqual([
      p(text('before')),
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph' },
              { type: 'heading1', content: [text('Head')] },
            ],
          },
        ],
      },
      {
        type: 'columnList',
        content: [
          { type: 'column', content: [p(text('alone'))] },
          { type: 'column', content: [{ type: 'paragraph' }] },
        ],
      },
      { type: 'toggle', content: [{ type: 'paragraph' }] },
      p(text('after')),
    ]);
    expect(notes).toEqual([
      expect.objectContaining({ code: 'body-adjusted', count: 3 }),
    ]);
  });

  it('keeps the text of what cannot be completed, in its place', async () => {
    const { content, notes } = await carry(
      [paragraph('before'), paragraph('odd'), paragraph('after')],
      (id, blocks) => {
        const odd = Object.values(blocks).find(
          (b) => b.content[0].text === 'odd'
        );
        odd.type = 'futureBlock';
        blocks.inner = {
          ...odd,
          id: 'inner',
          type: 'paragraph',
          parentId: odd.id,
          content: [text('inside it', link)],
        };
        expect(odd.parentId).toBe(id);
      }
    );
    expect(content).toEqual([
      p(text('before')),
      p(text('odd')),
      p(text('inside it', link)),
      p(text('after')),
    ]);
    expect(notes).toEqual([
      expect.objectContaining({ code: 'body-adjusted', count: 1 }),
    ]);
  });
});

describe('the image icon of a container', () => {
  const iconOf = (workspace: TransferWorkspace, id: string) =>
    Object.values(workspace.bodies.get(id)?.blocks ?? {}).find(
      (item) => item.type === 'blockquote'
    )?.attrs?.icon;
  const make = () => {
    const source = new TransferWorkspace(
      generateId(IdType.Workspace),
      'https://old.example.test',
      []
    );
    const image = generateId(IdType.Avatar);
    const root = source.create(IdType.Page, {
      type: 'page',
      parentId: 'space',
      name: 'Pictured',
    });
    setContent(source, root, [
      block('blockquote', [paragraph('Inside')], {
        container: true,
        icon: image,
      }),
    ]);
    return { source, image, root };
  };

  it('is uploaded again and gets the ID of the other workspace', async () => {
    const { source, image, root } = make();
    source.icons.set(image, strToU8('\u0089PNG picture', true));
    const { bytes } = await source.export(root);
    expect(manifestOf(bytes).icons).toMatchObject([{ mimeType: 'image/png' }]);
    const target = emptyWorkspace([]);
    await importInto(target, bytes);
    const icon = iconOf(target, nodeNamed(target, 'Pictured')[0]);
    expect(icon).toEqual(expect.stringMatching(/av$/));
    expect(icon).not.toBe(image);
    expect(target.icons.has(String(icon))).toBe(true);
  });

  it('is left out and noted when it cannot be read', async () => {
    const { source, root } = make();
    const { bytes } = await source.export(root);
    expect(manifestOf(bytes).notes.map(({ code }) => code)).toContain(
      'icon-unavailable'
    );
    const target = emptyWorkspace([]);
    await importInto(target, bytes);
    const [id] = nodeNamed(target, 'Pictured');
    expect(iconOf(target, id) ?? null).toBeNull();
    expect(JSON.stringify(target.bodies.get(id))).toContain('Inside');
  });
});
