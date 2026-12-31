import type { JSONContent } from '@tiptap/core';
import { strToU8 } from 'fflate';

import { boardColumnOrderKey, mapContentsToBlocks } from '@colanode/client/lib';
import {
  databaseViewAttributesSchema,
  fieldAttributesSchema,
  generateId,
  IdType,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type RecordAttributes,
} from '@colanode/core';

import { TransferWorkspace } from './transfer-workspace';

export const alice = {
  id: generateId(IdType.User),
  name: 'Alice',
  email: 'a@x.test',
};
export const bob = {
  id: generateId(IdType.User),
  name: 'Bob',
  email: 'b@x.test',
};
export const emoji = generateId(IdType.EmojiSkin);
export const icon = generateId(IdType.Icon);

export const text = (
  value: string,
  ...marks: JSONContent['marks'] & object
) => ({
  type: 'text',
  text: value,
  ...(marks.length > 0 && { marks }),
});
export const block = (
  type: string,
  content?: JSONContent[],
  attrs: Record<string, unknown> = {}
): JSONContent => ({
  type,
  attrs: { id: generateId(IdType.Block), ...attrs },
  ...(content && { content }),
});
export const paragraph = (value: string, attrs = {}) =>
  block('paragraph', [text(value)], attrs);

export const setContent = (
  workspace: TransferWorkspace,
  id: string,
  content: JSONContent[]
) => workspace.setBody(id, mapContentsToBlocks(id, content, new Map()));

export const fieldTypes = fieldAttributesSchema.options.map(
  (option) => option.shape.type.value
);
export const layouts = databaseViewAttributesSchema.shape.layout.options;

/** One of everything a page and a database can hold. */
export const buildSource = () => {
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
