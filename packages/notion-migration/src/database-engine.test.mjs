import assert from 'node:assert/strict';
import test from 'node:test';
import { generateNKeysBetween } from 'fractional-indexing';

import { createDatabaseConverter } from './database-engine.mjs';

const { convertDatabase, convertExistingView, convertTypedField } =
  createDatabaseConverter(generateNKeysBetween);
const properties = {
  title: { id: 'title', name: 'Name', type: 'title' },
  tags: { id: 'tags', name: 'Tags', type: 'multi_select' },
};
const fields = {
  tags: { id: 'tags-field', name: 'Tags', type: 'multi_select' },
};
const view = (cover) => ({
  id: 'gallery-1',
  type: 'gallery',
  name: 'Gallery',
  sorts: [{ property: 'title', direction: 'ascending' }],
  filter: { property: 'title', title: { contains: 'A' } },
  configuration: {
    properties: [{ property_id: 'tags', visible: true }],
    cover,
    cover_size: 'large',
    cover_aspect: 'contain',
    card_layout: 'compact',
  },
});

test('gallery settings, filters, and sort convert deterministically', () => {
  const first = convertExistingView(
    'db-1',
    view({ type: 'page_content' }),
    properties,
    fields
  );
  const second = convertExistingView(
    'db-1',
    view({ type: 'page_content' }),
    properties,
    fields
  );
  assert.deepEqual(first, second);
  assert.equal(first.settings?.layout, 'gallery');
  assert.equal(first.settings?.galleryCover, 'first-image');
  assert.equal(first.settings?.galleryCoverSize, 'large');
  assert.equal(first.settings?.galleryCoverAspect, 'contain');
  assert.equal(first.settings?.galleryCardLayout, 'compact');
  assert.equal(first.settings?.fields?.['tags-field']?.display, true);
  assert.deepEqual(
    Object.values(first.settings?.sorts ?? {}).map(({ fieldId }) => fieldId),
    ['name']
  );
  assert.equal(Object.values(first.settings?.filters ?? {})[0]?.type, 'field');
  assert(
    first.details.some(
      ({ code, setting }) =>
        code === 'view-presentation' && setting.includes('page_content')
    )
  );
});

test('explicitly cleared and omitted covers remain distinct', () => {
  const cleared = convertExistingView('db-1', view(null), properties, fields);
  assert.equal(cleared.settings?.galleryCover, 'none');
  const missing = view(undefined);
  delete missing.configuration.cover;
  const unknown = convertExistingView('db-1', missing, properties, fields);
  assert.equal(unknown.settings?.galleryCover, 'none');
  assert(
    unknown.details.some(({ setting }) => setting.includes('not supplied'))
  );
  const invalid = convertExistingView('db-1', view({}), properties, fields);
  assert.equal(invalid.settings?.galleryCover, 'none');
  assert(invalid.details.some(({ setting }) => setting.includes('invalid')));
  const legacy = convertExistingView(
    'db-1',
    view({ type: 'page_content_first' }),
    properties,
    fields
  );
  assert.equal(legacy.settings?.galleryCover, 'first-image');
});

test('unavailable cover sources remain visible in the difference report', () => {
  const page = convertExistingView(
    'db-1',
    view({ type: 'page_cover' }),
    properties,
    fields
  );
  assert.equal(page.settings?.galleryCover, 'page-cover');
  assert(
    page.details.some(
      ({ code, setting }) =>
        code === 'view-presentation' && setting.includes('page cover')
    )
  );
  const property = convertExistingView(
    'db-1',
    view({ type: 'property', property_id: 'missing' }),
    properties,
    fields
  );
  assert.equal(property.settings?.galleryCover, 'none');
  assert(property.details.some(({ setting }) => setting === 'missing'));
});

test('list view uses the same destination database fields, filters and order', () => {
  const source = {
    id: 'list-1',
    type: 'list',
    name: 'List',
    sorts: [{ property: 'title', direction: 'descending' }],
    filter: { property: 'title', title: { contains: 'A' } },
    configuration: {
      properties: [{ property_id: 'tags', visible: true, width: 120 }],
      group_by: { property_id: 'tags' },
    },
  };
  const first = convertExistingView('db-1', source, properties, fields);
  assert.deepEqual(
    first,
    convertExistingView('db-1', source, properties, fields)
  );
  assert.equal(first.settings?.layout, 'list');
  assert.equal(first.settings?.fields?.['tags-field']?.display, true);
  assert.equal(first.settings?.fields?.['tags-field']?.width, undefined);
  assert.equal(
    Object.values(first.settings?.sorts ?? {})[0]?.direction,
    'desc'
  );
  assert.equal(Object.values(first.settings?.filters ?? {})[0]?.type, 'field');
  assert(first.details.some(({ code }) => code === 'view-group'));
  assert(first.details.some(({ code }) => code === 'view-columns'));
});

// Notion's filter bar and its builder both narrow a view, and this converter
// cannot express every condition either one allows. The rule these tests hold
// to: a converted view may show records Notion hid, and may never hide records
// Notion showed. Extra rows are visible and correctable; a missing row is not.
const boardProperties = {
  title: { id: 'title', name: 'Name', type: 'title' },
  stage: {
    id: 'stage',
    name: 'Stage',
    type: 'select',
    select: { options: [{ id: 'todo', name: 'To do' }] },
  },
  owner: { id: 'owner', name: 'Owner', type: 'people' },
};
const boardFields = {
  stage: {
    id: 'stage-field',
    name: 'Stage',
    type: 'select',
    options: { 'stage-todo': { id: 'stage-todo', name: 'To do' } },
  },
};
const stageIs = {
  property: 'stage',
  select: { equals: 'To do' },
};
const ownerIs = { property: 'owner', people: { contains: 'someone' } };

test('an unconvertible condition is dropped and the rest of the AND is kept', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-1',
      type: 'board',
      name: 'Board',
      filter: { and: [stageIs, ownerIs] },
      configuration: { group_by: { property_id: 'stage' } },
    },
    boardProperties,
    boardFields
  );
  const filters = Object.values(result.settings?.filters ?? {});
  assert.equal(filters.length, 1);
  assert.equal(filters[0]?.fieldId, 'stage-field');
  assert.deepEqual(filters[0]?.value, ['stage-todo']);
  // The people property binds to no destination field, so the report names
  // the Notion property it could not read, by the name its people gave it
  // and the kind of column that would have been needed, rather than by the
  // identifier Notion knows it as, which nobody reading the report can look
  // up. The identifier is nowhere else to be read: the report is shown as it
  // stands and nothing matches on this.
  const dropped = result.details.find(({ code }) => code === 'view-filter');
  assert.equal(dropped?.setting, 'Owner (no people column here to read)');
  assert.equal(dropped?.approximate, true);
});

test('an OR this converter cannot express is dropped whole, never in part', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-2',
      type: 'board',
      name: 'Board',
      filter: { and: [stageIs, { or: [stageIs, ownerIs] }] },
      configuration: { group_by: { property_id: 'stage' } },
    },
    boardProperties,
    boardFields
  );
  // Keeping the readable half of the OR would hide the records the other half
  // let through. Only the AND conjunct that stands on its own survives.
  const filters = Object.values(result.settings?.filters ?? {});
  assert.equal(filters.length, 1);
  assert.equal(filters[0]?.fieldId, 'stage-field');
  assert(
    result.details.some(
      ({ code, setting, approximate }) =>
        code === 'view-filter' &&
        setting.startsWith('OR expression') &&
        approximate === true
    )
  );
});

test('a view whose every condition is dropped shows all records, not none', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-3',
      type: 'board',
      name: 'Board',
      filter: { and: [ownerIs] },
      configuration: { group_by: { property_id: 'stage' } },
    },
    boardProperties,
    boardFields
  );
  assert.deepEqual(result.settings?.filters, {});
  assert(result.details.some(({ code }) => code === 'view-filter'));
});

test('a timeline with no start date is shown as a table', () => {
  const result = convertExistingView(
    'db-1',
    { id: 'timeline-1', type: 'timeline', name: 'Timeline', configuration: {} },
    boardProperties,
    boardFields
  );
  assert.equal(result.settings?.layout, 'table');
  assert(
    result.details.some(
      ({ code, setting, approximate }) =>
        code === 'view-type' &&
        setting === 'timeline shown as a table' &&
        approximate === true
    )
  );
});

test('a view with no type at all is still refused', () => {
  const result = convertExistingView(
    'db-1',
    { id: 'blank-1', type: '', name: 'Blank', configuration: {} },
    boardProperties,
    boardFields
  );
  assert.equal(result.settings, null);
  assert(
    result.details.some(
      ({ code, approximate }) => code === 'view-type' && !approximate
    )
  );
});

test('a board grouped by something unbindable becomes a table, not nothing', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-4',
      type: 'board',
      name: 'By owner',
      filter: stageIs,
      configuration: { group_by: { property_id: 'owner' } },
    },
    boardProperties,
    boardFields
  );
  assert.equal(result.settings?.layout, 'table');
  assert.equal(result.settings?.groupBy, undefined);
  // The view's own conditions survive the change of layout.
  assert.equal(
    Object.values(result.settings?.filters ?? {})[0]?.fieldId,
    'stage-field'
  );
  assert(result.details.every(({ approximate }) => approximate === true));
});

test('a board keeps its grouping and reports the order it could not keep', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-5',
      type: 'board',
      name: 'By stage',
      configuration: {
        group_by: {
          property_id: 'stage',
          hidden_groups: ['todo'],
          sub_group_by: null,
        },
        sub_group_by: { property_id: 'stage' },
      },
    },
    boardProperties,
    boardFields
  );
  assert.equal(result.settings?.layout, 'board');
  assert.equal(result.settings?.groupBy, 'stage-field');
  // A group Notion hid is shown here: that widens the view, so it does not
  // hold the view back.
  assert(
    result.details.some(
      ({ setting, approximate }) =>
        setting === 'group order or visibility' && approximate === true
    )
  );
  assert(
    result.details.some(
      ({ setting, approximate }) =>
        setting === 'secondary group' && approximate === true
    )
  );
});

test('sorts and columns this converter cannot keep do not hold a view back', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'table-1',
      type: 'table',
      name: 'Table',
      sorts: [{ property: 'stage', direction: 'ascending' }],
      configuration: {
        properties: [{ property_id: 'ghost', visible: true }],
      },
    },
    boardProperties,
    boardFields
  );
  assert.equal(result.settings?.layout, 'table');
  assert(result.details.some(({ code }) => code === 'view-sort'));
  assert(result.details.some(({ code }) => code === 'view-columns'));
  assert(result.details.every(({ approximate }) => approximate === true));
});

const emptyText = {
  id: 'new-companion',
  name: 'Stage (Notion)',
  type: 'text',
  index: 'a1',
};

test('builds the separate companion definition with the supplied new identity and source options', () => {
  const next = convertTypedField(boardProperties.stage, emptyText);
  assert.equal(next.type, 'select');
  // This is a new-field template, not the original imported text field.
  assert.equal(next.id, emptyText.id);
  assert.equal(next.name, emptyText.name);
  assert.equal(next.index, emptyText.index);
  const options = Object.values(next.options);
  assert.deepEqual(
    options.map(({ name }) => name),
    ['To do']
  );
  // Running it twice has to name the option the same way, or a second pass
  // would write a different database than the first.
  assert.deepEqual(convertTypedField(boardProperties.stage, emptyText), next);
});

test('a column that is not text, or has no counterpart here, is left alone', () => {
  assert.equal(
    convertTypedField(boardProperties.stage, { ...emptyText, type: 'select' }),
    null
  );
  // rich_text is already text, and a formula has nothing to become.
  assert.equal(
    convertTypedField({ id: 'p', name: 'Stage', type: 'rich_text' }, emptyText),
    null
  );
  assert.equal(
    convertTypedField({ id: 'p', name: 'Stage', type: 'formula' }, emptyText),
    null
  );
  // The title is the record's own name, not a column that can be retyped.
  assert.equal(convertTypedField(boardProperties.title, emptyText), null);
});

test('a board grouped by a person keeps its columns', () => {
  const grouped = (fields) =>
    convertExistingView(
      'db-1',
      {
        id: 'board-3',
        type: 'board',
        name: 'By owner',
        configuration: { group_by: { property_id: 'owner' } },
      },
      boardProperties,
      fields
    );
  // The app groups a board by a collaborator column, so a Notion board
  // grouped by a person has a counterpart here and stays a board.
  const withPerson = grouped({
    ...boardFields,
    owner: { id: 'owner-field', name: 'Owner', type: 'collaborator' },
  });
  assert.equal(withPerson.settings.layout, 'board');
  assert.equal(withPerson.settings.groupBy, 'owner-field');
  assert.equal(
    withPerson.details.some(({ code }) => code === 'view-group'),
    false
  );
  // Without that column there is nothing to draw the columns from, and the
  // view still has to show every record, so it reads as a table.
  const without = grouped(boardFields);
  assert.equal(without.settings.layout, 'table');
  assert.ok(without.details.some(({ code }) => code === 'view-group'));
});

// Notion's builder lets an OR mix fields and operators freely. A saved view
// here holds one level of grouping, so an OR whose every branch converts is
// kept as that group rather than thrown away.
const doneProperties = {
  ...boardProperties,
  done: { id: 'done', name: 'Done', type: 'checkbox' },
};
const doneFields = {
  ...boardFields,
  done: { id: 'done-field', name: 'Done', type: 'boolean' },
};
const doneIs = { property: 'done', checkbox: { equals: true } };
const stageEmpty = { property: 'stage', select: { is_empty: true } };

test('an OR whose every branch converts is kept as an OR group', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-4',
      type: 'board',
      name: 'Board',
      filter: { and: [{ or: [stageIs, doneIs] }] },
      configuration: { group_by: { property_id: 'stage' } },
    },
    doneProperties,
    doneFields
  );
  const filters = Object.values(result.settings?.filters ?? {});
  assert.equal(filters.length, 1);
  const group = filters[0];
  assert.equal(group?.type, 'group');
  assert.equal(group?.operator, 'or');
  assert.deepEqual(
    group?.filters.map(({ fieldId, operator }) => [fieldId, operator]),
    [
      ['stage-field', 'is_in'],
      ['done-field', 'is_true'],
    ]
  );
  // Every condition is carried, so nothing is reported as dropped.
  assert(!result.details.some(({ code }) => code === 'view-filter'));
});

test('an OR group and its branches each carry an id of their own', () => {
  const source = {
    id: 'board-5',
    type: 'board',
    name: 'Board',
    filter: { and: [{ or: [stageIs, stageEmpty] }] },
    configuration: { group_by: { property_id: 'stage' } },
  };
  const result = convertExistingView(
    'db-1',
    source,
    doneProperties,
    doneFields
  );
  const [id, group] = Object.entries(result.settings?.filters ?? {})[0] ?? [];
  assert.equal(group?.id, id);
  // Both branches read the same field, so positional ids keep them apart.
  const ids = group?.filters.map(({ id: branch }) => branch) ?? [];
  assert.equal(new Set([...ids, id]).size, 3);
  assert.deepEqual(
    result,
    convertExistingView('db-1', source, doneProperties, doneFields)
  );
});

test('an OR of one branch is kept, not dropped as unreadable', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'board-6',
      type: 'board',
      name: 'Board',
      filter: { and: [{ or: [doneIs] }] },
      configuration: { group_by: { property_id: 'stage' } },
    },
    doneProperties,
    doneFields
  );
  const filters = Object.values(result.settings?.filters ?? {});
  assert.equal(filters.length, 1);
  assert.equal(filters[0]?.operator, 'or');
  assert.equal(filters[0]?.filters?.[0]?.fieldId, 'done-field');
});

test('an explicitly unbound source never borrows a same-name native column after a conflict', () => {
  const native = {
    ...boardFields,
    owner: { id: 'local-person', name: 'Owner', type: 'collaborator' },
  };
  const result = convertExistingView(
    'db-1',
    {
      id: 'conflicting-board',
      name: 'Owner board',
      type: 'board',
      configuration: { group_by: { property_id: 'owner' } },
    },
    boardProperties,
    native,
    { owner: '' }
  );
  assert.equal(result.settings.layout, 'table');
  assert(result.details.some(({ code }) => code === 'view-group'));
});

const calendarProperties = {
  ...boardProperties,
  due: { id: 'due', name: 'Due', type: 'date' },
};
const calendarFields = {
  ...boardFields,
  due: { id: 'due-field', name: 'Due', type: 'date' },
};

test('a calendar keeps its layout and lays out on its date field', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'calendar-1',
      type: 'calendar',
      name: 'Calendar',
      configuration: { date_property_id: 'due', view_range: 'month' },
    },
    calendarProperties,
    calendarFields
  );
  assert.equal(result.settings?.layout, 'calendar');
  assert.equal(result.settings?.groupBy, 'due-field');
  assert(!result.details.some(({ code }) => code === 'view-type'));
});

test('a calendar whose date field is gone is shown as a table', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'calendar-2',
      type: 'calendar',
      name: 'Calendar',
      configuration: { date_property_id: 'deleted' },
    },
    calendarProperties,
    calendarFields
  );
  assert.equal(result.settings?.layout, 'table');
  assert.equal(result.settings?.groupBy, undefined);
  assert(
    result.details.some(
      ({ code, setting }) =>
        code === 'view-type' && setting === 'calendar shown as a table'
    )
  );
});

test('a calendar pointed at a column that is not a date falls back', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'calendar-3',
      type: 'calendar',
      name: 'Calendar',
      configuration: { date_property_id: 'stage' },
    },
    calendarProperties,
    calendarFields
  );
  assert.equal(result.settings?.layout, 'table');
  assert.equal(result.settings?.groupBy, undefined);
});

test('a calendar lays out on the typed column, not the text one kept beside it', () => {
  // Enrichment gives a guessed text column the type Notion says it has and
  // keeps the original beside it under a different name. The calendar has to
  // follow the typed one.
  const result = convertExistingView(
    'db-1',
    {
      id: 'calendar-4',
      type: 'calendar',
      name: 'Calendar',
      configuration: { date_property_id: 'due' },
    },
    calendarProperties,
    {
      ...boardFields,
      dueText: { id: 'due-text', name: 'Due(文字列変換)', type: 'text' },
      due: { id: 'due-typed', name: 'Due', type: 'date' },
    }
  );
  assert.equal(result.settings?.layout, 'calendar');
  assert.equal(result.settings?.groupBy, 'due-typed');
});

test('a view type with no counterpart here is shown as a table', () => {
  const result = convertExistingView(
    'db-1',
    { id: 'chart-1', type: 'chart', name: 'Chart', configuration: {} },
    boardProperties,
    boardFields
  );
  assert.equal(result.settings?.layout, 'table');
  assert(
    result.details.some(({ setting }) => setting === 'chart shown as a table')
  );
});

const timelineProperties = {
  ...calendarProperties,
  done: { id: 'done', name: 'Finished', type: 'date' },
};
const timelineFields = {
  ...calendarFields,
  done: { id: 'done-field', name: 'Finished', type: 'date' },
};
const timeline = (configuration) =>
  convertExistingView(
    'db-1',
    { id: 'timeline-2', type: 'timeline', name: 'Timeline', configuration },
    timelineProperties,
    timelineFields
  );

test('a timeline keeps its two dates, its grouping and its zoom', () => {
  const result = timeline({
    date_property_id: 'due',
    end_date_property_id: 'done',
    group_by: { property_id: 'stage' },
    preference: { zoom_level: 'quarter' },
  });
  // Stored as a table, which is what an older client shows.
  assert.equal(result.settings?.layout, 'table');
  assert.deepEqual(result.settings?.timeline, {
    startFieldId: 'due-field',
    endFieldId: 'done-field',
    scale: 'week',
  });
  assert.equal(result.settings?.groupBy, 'stage-field');
  assert(!result.details.some(({ code }) => code === 'view-type'));
  assert(result.details.every(({ approximate }) => approximate));
});

test('a timeline on one date takes its end from the column beside it', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'timeline-3',
      type: 'timeline',
      name: 'Timeline',
      configuration: { date_property_id: 'due', end_date_property_id: null },
    },
    calendarProperties,
    {
      ...calendarFields,
      'due-end': { id: 'due-end', name: 'Due(終了)', type: 'date' },
    },
    {},
    { due: 'due-end' }
  );
  assert.deepEqual(result.settings?.timeline, {
    startFieldId: 'due-field',
    endFieldId: 'due-end',
  });
});

test('an unusable timeline setting is reported', () => {
  const noEnd = timeline({
    date_property_id: 'due',
    end_date_property_id: 'stage',
  });
  assert.deepEqual(noEnd.settings?.timeline, { startFieldId: 'due-field' });
  assert(
    noEnd.details.some(({ setting }) => setting === 'timeline end: stage')
  );
  assert(
    noEnd.details.some(
      ({ setting }) => setting === 'timeline grouping was not supplied'
    )
  );

  const noStart = timeline({ date_property_id: 'stage' });
  assert.equal(noStart.settings?.timeline, undefined);
  assert.equal(noStart.settings?.layout, 'table');
  assert(
    noStart.details.some(
      ({ setting }) => setting === 'timeline shown as a table'
    )
  );
});

const day = (id, start, end = null) => ({
  id,
  type: 'date',
  date: { start, end, time_zone: null },
});

test('generated range ends avoid source names and retain stable IDs on resume', () => {
  const input = {
    properties: {
      ...timelineProperties,
      existing: { id: 'native-end', name: 'Due(終了)', type: 'date', date: {} },
    },
    views: [],
    dateRanges: ['due'],
  };
  const first = convertDatabase('db-1', input),
    again = convertDatabase('db-1', input);
  assert.deepEqual(first.settings, again.settings);
  const fields = Object.values(first.settings.fields);
  assert.equal(new Set(fields.map(({ name }) => name)).size, fields.length);
  assert(fields.some(({ name }) => name === 'Due(終了 2)'));
  const values = first.record({
    Due: day('due', '2026-01-05', '2026-01-09'),
    existing: day('native-end', '2026-02-01'),
  }).fields;
  assert.equal(
    values[fields.find(({ name }) => name === 'Due(終了 2)').id].value,
    '2026-01-09'
  );
  assert.equal(
    values[fields.find(({ name }) => name === 'Due(終了)').id].value,
    '2026-02-01'
  );
});

test('a same-name manually added end column is not evidence of a date range', () => {
  const result = convertExistingView(
    'db-1',
    {
      id: 'view',
      name: 'Timeline',
      type: 'timeline',
      configuration: { date_property_id: 'due' },
    },
    calendarProperties,
    {
      ...calendarFields,
      manual: { id: 'manual', name: 'Due(終了)', type: 'date' },
    }
  );
  assert.equal(result.settings.timeline.endFieldId, undefined);
  assert(
    result.details.some(
      ({ setting }) => setting === 'unverified timeline range end: Due(終了)'
    )
  );
});

test('the last day of a date range is written to a column of its own', () => {
  const converted = convertDatabase('db-1', {
    properties: timelineProperties,
    views: [
      {
        id: 'timeline-4',
        type: 'timeline',
        name: 'Timeline',
        configuration: { date_property_id: 'due' },
      },
    ],
    dateRanges: ['due'],
  });
  const fields = Object.values(converted.settings.fields).sort((a, b) =>
    a.index < b.index ? -1 : 1
  );
  const due = fields.findIndex(({ name }) => name === 'Due');
  const end = fields[due + 1];
  assert.equal(end.name, 'Due(終了)');
  assert.equal(end.type, 'date');
  assert(!fields.some(({ name }) => name === 'Finished(終了)'));
  assert.deepEqual(converted.views[0].settings.timeline, {
    startFieldId: fields[due].id,
    endFieldId: end.id,
  });

  const range = converted.record({
    Due: day('due', '2026-01-05', '2026-01-09'),
  });
  assert.deepEqual(range, {
    fields: {
      [fields[due].id]: { type: 'string', value: '2026-01-05' },
      [end.id]: { type: 'string', value: '2026-01-09' },
    },
    details: [],
  });
  // A time of day is still dropped, and still reported.
  const timed = converted.record({
    Due: day('due', '2026-01-05', '2026-01-09T18:00:00.000Z'),
  });
  assert.equal(timed.fields[end.id].value, '2026-01-09');
  assert.equal(timed.details[0].code, 'record-date-time-or-range');
  const single = converted.record({ Due: day('due', '2026-01-05') });
  assert.deepEqual(Object.keys(single.fields), [fields[due].id]);
});

test('records captured with the database show which dates hold ranges', () => {
  const input = { properties: timelineProperties, views: [] };
  const names = (records) =>
    Object.values(
      convertDatabase('db-1', { ...input, records }).settings.fields
    ).map(({ name }) => name);
  assert(!names([]).includes('Due(終了)'));
  assert(
    names([
      { properties: { Due: day('due', '2026-01-05', '2026-01-09') } },
    ]).includes('Due(終了)')
  );
});

test('a timeline grouped by a relation keeps its bars and names the column', () => {
  const result = timeline({
    date_property_id: 'due',
    group_by: {
      type: 'relation',
      property_id: 'project',
      property_name: 'Project',
      sort: { type: 'ascending' },
      hide_empty_groups: true,
    },
  });
  assert.deepEqual(result.settings?.timeline, { startFieldId: 'due-field' });
  assert.equal(result.settings?.groupBy, undefined);
  assert.deepEqual(result.details, [
    {
      code: 'view-group',
      setting: 'timeline not grouped by relation: Project',
      view: 'Timeline',
      approximate: true,
    },
  ]);
});

test('a relation is never built as a column beside the text it came from', () => {
  // The enrichment turns a Notion property into a column of its own and
  // keeps the text it came from beside it. A relation must not take that
  // road: the text of a relation cell names rows that whoever reads this
  // database need not be able to see.
  assert.equal(
    convertTypedField(
      { id: 'uses', name: 'Uses', type: 'relation', relation: {} },
      { id: 'uses-field', name: 'Uses', index: 'a0', type: 'text' }
    ),
    null
  );
});
