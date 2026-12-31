import { z } from 'zod/v4';

import {
  AgentInputError,
  parseAgentInput,
} from '@colanode/core/lib/agent-input';
import { generateId, IdType, SpecialId } from '@colanode/core/lib/id';
import { generateFractionalIndex } from '@colanode/core/lib/nodes';
import { compareString, isValidEmail } from '@colanode/core/lib/utils';
import type {
  DatabaseViewAttributes,
  DatabaseViewFieldFilterAttributes,
} from '@colanode/core/registry/nodes/database-view';
import type {
  FieldAttributes,
  SelectOptionAttributes,
} from '@colanode/core/registry/nodes/field';
import type { FieldValue } from '@colanode/core/registry/nodes/field-value';

export const AGENT_DATABASE_LIMITS = {
  fields: 50,
  options: 100,
  views: 10,
  records: 100,
  conditions: 20,
  sorts: 10,
  text: 100_000,
} as const;

export const agentOptionColors = [
  'gray',
  'blue',
  'green',
  'yellow',
  'orange',
  'red',
  'purple',
  'pink',
  'brown',
] as const;

const label = z.string().trim().min(1).max(200);
const plainField = <Type extends string>(type: Type) =>
  z.strictObject({ type: z.literal(type), name: label });
const choiceField = <Type extends string>(type: Type) =>
  z.strictObject({
    type: z.literal(type),
    name: label,
    options: z
      .array(
        z.union(
          [
            label,
            z.strictObject({
              name: label,
              color: z.enum(agentOptionColors).optional(),
            }),
          ],
          'Use a name, or {name, color}'
        )
      )
      .max(AGENT_DATABASE_LIMITS.options)
      .optional(),
  });

const fieldTypes = [
  plainField('text'),
  plainField('number'),
  plainField('boolean'),
  plainField('date'),
  plainField('url'),
  plainField('email'),
  plainField('phone'),
  choiceField('select'),
  choiceField('multi_select'),
] as const;

const unknownType =
  (what: string, names: readonly string[]) => (issue: { code?: string }) =>
    issue.code === 'invalid_union'
      ? `Unknown ${what}. Use one of ${names.join(', ')}`
      : undefined;

const agentFieldsSchema = z
  .array(
    z.discriminatedUnion('type', fieldTypes, {
      error: unknownType(
        'field type',
        fieldTypes.map(({ shape }) => shape.type.value)
      ),
    })
  )
  .max(AGENT_DATABASE_LIMITS.fields);

type Fields = Record<string, FieldAttributes>;

const refuseRepeated = (names: readonly string[], path: string) => {
  const seen = new Set<string>();
  names.forEach((name, position) => {
    if (seen.has(name))
      throw new AgentInputError(
        `${path}[${position}].name`,
        `The name "${name}" is used twice`
      );
    seen.add(name);
  });
};

/** Turns the columns an agent asks for into fields with IDs and an order. */
export const buildAgentFields = (input: unknown): Fields => {
  const columns = parseAgentInput(agentFieldsSchema, input, 'fields');
  refuseRepeated(
    columns.map(({ name }) => name),
    'fields'
  );
  const fields: Fields = {};
  let index: string | null = null;
  columns.forEach((column, position) => {
    if (column.name === SpecialId.Name)
      throw new AgentInputError(
        `fields[${position}].name`,
        '"name" is the title that every row has already'
      );
    const id = generateId(IdType.Field);
    index = generateFractionalIndex(index, null);
    if (column.type !== 'select' && column.type !== 'multi_select') {
      fields[id] = { id, type: column.type, name: column.name, index };
      return;
    }
    const choices = (column.options ?? []).map((option) =>
      typeof option === 'string' ? { name: option, color: undefined } : option
    );
    refuseRepeated(
      choices.map(({ name }) => name),
      `fields[${position}].options`
    );
    const options: Record<string, SelectOptionAttributes> = {};
    let optionIndex: string | null = null;
    choices.forEach((option, order) => {
      const optionId = generateId(IdType.SelectOption);
      optionIndex = generateFractionalIndex(optionIndex, null);
      options[optionId] = {
        id: optionId,
        name: option.name,
        color:
          option.color ?? agentOptionColors[order % agentOptionColors.length]!,
        index: optionIndex,
      };
    });
    fields[id] = { id, type: column.type, name: column.name, index, options };
  });
  return fields;
};

const quoted = (names: readonly string[]) =>
  names
    .slice(0, 50)
    .map((name) => `"${name.slice(0, 200)}"`)
    .join(', ') || 'none';

/** Finds a column or an option by its ID, or by a name that only it has. */
const find = <Item extends { id: string; name: string; index: string }>(
  items: Record<string, Item>,
  reference: string,
  what: string,
  path: string
): Item => {
  if (Object.hasOwn(items, reference)) return items[reference]!;
  const all = Object.values(items).sort((a, b) =>
    compareString(a.index, b.index)
  );
  const named = all.filter(({ name }) => name.trim() === reference.trim());
  if (named.length === 1) return named[0]!;
  throw new AgentInputError(
    path,
    named.length > 1
      ? `Several ${what}s are named "${reference.slice(0, 200)}". Use the ID`
      : `There is no ${what} "${reference.slice(0, 200)}". There are: ${quoted(
          all.map(({ name }) => name)
        )}`
  );
};

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
/** The app stores the midnight in UTC of the day somebody picks. */
const readDate = (value: unknown, path: string) => {
  const stored = `${String(value)}T00:00:00.000Z`;
  if (typeof value === 'string' && datePattern.test(value)) {
    const date = new Date(stored);
    if (!Number.isNaN(date.getTime()) && date.toISOString() === stored)
      return stored;
  }
  throw new AgentInputError(path, 'Use a day such as "2026-01-31"');
};

const readText = (value: unknown, path: string, what = 'text') => {
  if (typeof value !== 'string')
    throw new AgentInputError(path, `Use ${what} in a string`);
  if (value.length > AGENT_DATABASE_LIMITS.text)
    throw new AgentInputError(
      path,
      `One value can hold ${AGENT_DATABASE_LIMITS.text} characters`
    );
  return value;
};

const readNumber = (value: unknown, path: string) => {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new AgentInputError(path, 'Use a number without quotes');
  return value;
};

const readUrl = (value: unknown, path: string) => {
  const text = readText(value, path, 'an address');
  try {
    if (['http:', 'https:'].includes(new URL(text).protocol)) return text;
  } catch {
    // Reported below, as an address of another kind is.
  }
  throw new AgentInputError(path, 'Use a complete http or https address');
};

type ChoiceField = Extract<
  FieldAttributes,
  { type: 'select' | 'multi_select' }
>;

const readChoice = (field: ChoiceField, value: unknown, path: string) => {
  if (typeof value !== 'string')
    throw new AgentInputError(path, 'Use the name of an option');
  return find(field.options ?? {}, value, 'option', path).id;
};

const readChoices = (field: ChoiceField, value: unknown, path: string) => {
  if (!Array.isArray(value))
    throw new AgentInputError(path, 'Use a list of option names');
  return [
    ...new Set(
      value.map((item, position) =>
        readChoice(field, item, `${path}[${position}]`)
      )
    ),
  ];
};

/** The stored value of a cell, or null for a cell that is empty in the app. */
const readValue = (
  field: FieldAttributes,
  value: unknown,
  path: string
): FieldValue | null => {
  if (value === null || value === '') return null;
  switch (field.type) {
    case 'text':
      return { type: 'text', value: readText(value, path) };
    case 'number':
      return { type: 'number', value: readNumber(value, path) };
    case 'boolean':
      if (typeof value !== 'boolean')
        throw new AgentInputError(path, 'Use true or false');
      return value ? { type: 'boolean', value } : null;
    case 'date':
      return { type: 'string', value: readDate(value, path) };
    case 'url':
      return { type: 'string', value: readUrl(value, path) };
    case 'email': {
      const text = readText(value, path, 'an email address');
      if (text.length > 320 || !isValidEmail(text))
        throw new AgentInputError(path, 'Use an email address');
      return { type: 'string', value: text };
    }
    case 'phone': {
      const text = readText(value, path, 'a phone number');
      if (text.length > 100)
        throw new AgentInputError(path, 'Use a phone number');
      return { type: 'string', value: text };
    }
    case 'select':
      return { type: 'string', value: readChoice(field, value, path) };
    case 'multi_select': {
      const choices = readChoices(field, value, path);
      return choices.length > 0
        ? { type: 'string_array', value: choices }
        : null;
    }
    default:
      throw new AgentInputError(
        path,
        `The column "${field.name.slice(0, 200)}" is of the type ${field.type}, which this API cannot write`
      );
  }
};

/** Reads cells by column name or ID. A null empties the cell. */
export const buildAgentValues = (
  fields: Fields,
  input: unknown,
  path = 'values'
): Record<string, FieldValue | null> => {
  const cells = parseAgentInput(z.record(z.string(), z.unknown()), input, path);
  const values: Record<string, FieldValue | null> = {};
  for (const [reference, value] of Object.entries(cells)) {
    const at = `${path}.${reference.slice(0, 200)}`;
    const field = find(fields, reference, 'column', at);
    if (Object.hasOwn(values, field.id))
      throw new AgentInputError(at, 'This column is given twice');
    values[field.id] = readValue(field, value, at);
  }
  return values;
};

const agentRecordsSchema = z
  .array(
    z.strictObject({
      name: z.string().trim().min(1).max(2_000),
      values: z.record(z.string(), z.unknown()).optional(),
    })
  )
  .min(1)
  .max(AGENT_DATABASE_LIMITS.records);

export const buildAgentRecords = (fields: Fields, input: unknown) =>
  parseAgentInput(agentRecordsSchema, input, 'records').map(
    ({ name, values }, position) => ({
      name,
      fields: Object.fromEntries(
        Object.entries(
          buildAgentValues(fields, values ?? {}, `records[${position}].values`)
        ).filter((entry): entry is [string, FieldValue] => entry[1] !== null)
      ),
    })
  );

const agentRecordUpdatesSchema = z
  .array(
    z.strictObject({
      id: z.string().max(100),
      expectedRevision: z
        .string()
        .regex(/^\d+$/, 'Use the revision returned by the server'),
      name: z.string().trim().min(1).max(2_000).optional(),
      values: z.record(z.string(), z.unknown()).optional(),
    })
  )
  .min(1)
  .max(AGENT_DATABASE_LIMITS.records);

/** Reads changes to rows that exist, each with the revision it is based on. */
export const buildAgentRecordUpdates = (fields: Fields, input: unknown) => {
  const seen = new Set<string>();
  return parseAgentInput(agentRecordUpdatesSchema, input, 'records').map(
    ({ values, ...record }, position) => {
      if (seen.has(record.id))
        throw new AgentInputError(
          `records[${position}].id`,
          'This row is given twice'
        );
      seen.add(record.id);
      return {
        ...record,
        values: buildAgentValues(
          fields,
          values ?? {},
          `records[${position}].values`
        ),
      };
    }
  );
};

const textOperators = [
  'is_equal_to',
  'is_not_equal_to',
  'contains',
  'does_not_contain',
  'is_empty',
  'is_not_empty',
];
const choiceOperators = ['is_in', 'is_not_in', 'is_empty', 'is_not_empty'];

/** The filters each column can have in the app; a web test compares both. */
export const agentFilterOperators: Partial<
  Record<FieldAttributes['type'] | 'name', readonly string[]>
> = {
  name: textOperators,
  text: textOperators,
  url: textOperators,
  email: textOperators,
  phone: textOperators,
  boolean: ['is_true', 'is_false'],
  select: choiceOperators,
  multi_select: choiceOperators,
  number: [
    'is_equal_to',
    'is_not_equal_to',
    'is_greater_than',
    'is_less_than',
    'is_greater_than_or_equal_to',
    'is_less_than_or_equal_to',
    'is_empty',
    'is_not_empty',
  ],
  date: [
    'is_equal_to',
    'is_not_equal_to',
    'is_on_or_after',
    'is_on_or_before',
    'is_after',
    'is_before',
    'is_empty',
    'is_not_empty',
  ],
};
const withoutValue = new Set([
  'is_empty',
  'is_not_empty',
  'is_true',
  'is_false',
]);

const reference = z.string().min(1).max(200);
const viewBase = {
  name: label,
  filters: z
    .strictObject({
      match: z.enum(['all', 'any']).optional(),
      conditions: z
        .array(
          z.strictObject({
            field: reference,
            operator: z.string().max(50),
            value: z.unknown().optional(),
          })
        )
        .min(1)
        .max(AGENT_DATABASE_LIMITS.conditions),
    })
    .optional(),
  sorts: z
    .array(
      z.strictObject({ field: reference, direction: z.enum(['asc', 'desc']) })
    )
    .max(AGENT_DATABASE_LIMITS.sorts)
    .optional(),
  /** The columns to show, in this order. Every other one is hidden. */
  visibleFields: z.array(reference).max(200).optional(),
};

const viewLayouts = [
  z.strictObject({ layout: z.literal('table'), ...viewBase }),
  z.strictObject({ layout: z.literal('list'), ...viewBase }),
  z.strictObject({ layout: z.literal('gallery'), ...viewBase }),
  z.strictObject({
    layout: z.literal('board'),
    groupBy: reference,
    ...viewBase,
  }),
  z.strictObject({
    layout: z.literal('calendar'),
    dateField: reference,
    ...viewBase,
  }),
  z.strictObject({
    layout: z.literal('timeline'),
    startField: reference,
    endField: reference.optional(),
    scale: z.enum(['day', 'week', 'month']).optional(),
    groupBy: reference.optional(),
    ...viewBase,
  }),
] as const;

const agentViewSchema = z.discriminatedUnion('layout', viewLayouts, {
  error: unknownType(
    'layout',
    viewLayouts.map(({ shape }) => shape.layout.value)
  ),
});

export const agentViewsSchema = z
  .array(z.unknown())
  .max(AGENT_DATABASE_LIMITS.views);

const groupTypes = ['select', 'multi_select', 'collaborator', 'created_by'];
const calendarTypes = ['date', 'created_at', 'updated_at'];

/** Turns a view that names its columns into the stored attributes of one. */
export const buildAgentView = (input: {
  databaseId: string;
  fields: Fields;
  index: string;
  view: unknown;
  path?: string;
}): DatabaseViewAttributes => {
  const { fields, path: root = 'view' } = input;
  const view = parseAgentInput(agentViewSchema, input.view, root);

  const column = (value: string, path: string, types?: readonly string[]) => {
    const field = find(fields, value, 'column', path);
    if (types && !types.includes(field.type))
      throw new AgentInputError(
        path,
        `The column "${field.name.slice(0, 200)}" is of the type ${field.type}. Use a column of the type ${types.join(' or ')}`
      );
    return field;
  };

  const condition = (
    item: NonNullable<typeof view.filters>['conditions'][number],
    position: number
  ): DatabaseViewFieldFilterAttributes => {
    const at = `${root}.filters.conditions[${position}]`;
    const field =
      item.field === SpecialId.Name ? null : column(item.field, `${at}.field`);
    const operators = agentFilterOperators[field?.type ?? 'name'];
    if (!operators)
      throw new AgentInputError(
        `${at}.field`,
        `A column of the type ${field?.type} cannot be filtered through this API`
      );
    if (!operators.includes(item.operator))
      throw new AgentInputError(
        `${at}.operator`,
        `Use one of ${operators.join(', ')}`
      );
    const base = {
      id: generateId(IdType.ViewFilter),
      type: 'field' as const,
      fieldId: field?.id ?? SpecialId.Name,
      operator: item.operator,
    };
    if (withoutValue.has(item.operator)) {
      if (item.value !== undefined && item.value !== null)
        throw new AgentInputError(
          `${at}.value`,
          `${item.operator} takes no value`
        );
      return base;
    }

    // The app drops a condition that has nothing to compare with.
    if (
      item.value === undefined ||
      item.value === null ||
      item.value === '' ||
      (Array.isArray(item.value) && item.value.length === 0)
    )
      throw new AgentInputError(
        `${at}.value`,
        `${item.operator} needs a value`
      );
    if (field?.type === 'select' || field?.type === 'multi_select')
      return {
        ...base,
        value: Array.isArray(item.value)
          ? readChoices(field, item.value, `${at}.value`)
          : [readChoice(field, item.value, `${at}.value`)],
      };
    if (field?.type === 'number')
      return { ...base, value: readNumber(item.value, `${at}.value`) };
    if (field?.type === 'date')
      return { ...base, value: readDate(item.value, `${at}.value`) };
    return { ...base, value: readText(item.value, `${at}.value`) };
  };

  const conditions = view.filters?.conditions.map(condition) ?? [];
  const groupId = generateId(IdType.ViewFilter);
  const filters: DatabaseViewAttributes['filters'] =
    view.filters?.match === 'any' && conditions.length > 1
      ? {
          [groupId]: {
            id: groupId,
            type: 'group',
            operator: 'or',
            filters: conditions,
          },
        }
      : Object.fromEntries(conditions.map((item) => [item.id, item]));

  const sorted = new Set<string>();
  const sorts = (view.sorts ?? []).map((sort, position) => {
    const at = `${root}.sorts[${position}].field`;
    const fieldId =
      sort.field === SpecialId.Name
        ? SpecialId.Name
        : column(sort.field, at).id;
    if (sorted.has(fieldId))
      throw new AgentInputError(at, 'This column is sorted twice');
    sorted.add(fieldId);
    return {
      id: generateId(IdType.ViewSort),
      fieldId,
      direction: sort.direction,
    };
  });

  const shown: NonNullable<DatabaseViewAttributes['fields']> = {};
  if (view.visibleFields) {
    let index: string | null = null;
    view.visibleFields.forEach((name, position) => {
      const at = `${root}.visibleFields[${position}]`;
      const { id } = column(name, at);
      if (Object.hasOwn(shown, id))
        throw new AgentInputError(at, 'This column is listed twice');
      index = generateFractionalIndex(index, null);
      shown[id] = { id, display: true, index };
    });
    for (const id of Object.keys(fields)) shown[id] ??= { id, display: false };
  }

  const layout = (): Pick<
    DatabaseViewAttributes,
    'layout' | 'groupBy' | 'timeline'
  > => {
    switch (view.layout) {
      case 'board':
        return {
          layout: 'board',
          groupBy: column(view.groupBy, `${root}.groupBy`, groupTypes).id,
        };
      case 'calendar':
        return {
          layout: 'calendar',
          groupBy: column(view.dateField, `${root}.dateField`, calendarTypes)
            .id,
        };
      case 'timeline':
        return {
          // A timeline is stored on a table; see databaseViewAttributesSchema.
          layout: 'table',
          timeline: {
            startFieldId: column(view.startField, `${root}.startField`, [
              'date',
            ]).id,
            ...(view.endField && {
              endFieldId: column(view.endField, `${root}.endField`, ['date'])
                .id,
            }),
            ...(view.scale && { scale: view.scale }),
          },
          ...(view.groupBy && {
            groupBy: column(view.groupBy, `${root}.groupBy`, groupTypes).id,
          }),
        };
      default:
        return { layout: view.layout };
    }
  };

  return {
    type: 'database_view',
    parentId: input.databaseId,
    name: view.name,
    index: input.index,
    ...layout(),
    ...(conditions.length > 0 && { filters }),
    ...(sorts.length > 0 && {
      sorts: Object.fromEntries(sorts.map((sort) => [sort.id, sort])),
    }),
    ...(view.visibleFields && { fields: shown }),
  };
};
