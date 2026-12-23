import {
  generateFractionalIndex,
  generateId,
  IdType,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type FieldValue,
  type SelectOptionAttributes,
} from '@colanode/core';

import type { NotionRowProperty } from './notion-import-html';

export type NotionImportRow = {
  values?: string[];
  properties?: Map<string, NotionRowProperty | null>;
};

const notionTypes = {
  select: 'select',
  status: 'select',
  multi_select: 'multi_select',
  number: 'number',
  date: 'date',
  checkbox: 'boolean',
  text: 'text',
} as const;
type ImportedType = (typeof notionTypes)[keyof typeof notionTypes];
type ImportedValue = string | number | boolean | string[];

const propertyType = (property: NotionRowProperty) =>
  Object.hasOwn(notionTypes, property.type)
    ? notionTypes[property.type as keyof typeof notionTypes]
    : 'unsupported';

const englishMonths = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];

// A Notion date property holds either one date or a span, written with an
// arrow between the two ends. This app's date field holds one date, so a span
// needs two of them. Splitting here is what lets the two halves stay dates:
// read whole, the arrow matches no date and the column falls back to text,
// which is how spans have been arriving.
const DATE_RANGE = /\s*(?:→|->|–|—)\s*/;

export function splitDateRange(raw: string) {
  const parts = raw.split(DATE_RANGE);
  return parts.length === 2
    ? { start: parts[0]!.trim(), end: parts[1]!.trim() }
    : null;
}

function readDate(raw: string) {
  const named = raw.match(/^@?\s*([a-z]+)\s+(\d{1,2}),\s*(\d{4})$/i);
  if (named) {
    const month = named[1]!.toLowerCase();
    const index = englishMonths.findIndex(
      (name) => month === name || month === name.slice(0, 3)
    );
    if (index < 0) return undefined;
    raw = `${named[3]}-${String(index + 1).padStart(2, '0')}-${named[2]!.padStart(2, '0')}`;
  }
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
      raw
    )
  )
    return undefined;
  const day = new Date(raw.slice(0, 10) + 'T00:00:00Z');
  if (
    !Number.isFinite(day.getTime()) ||
    day.toISOString().slice(0, 10) !== raw.slice(0, 10)
  )
    return undefined;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function readValue(
  type: ImportedType,
  raw: string,
  property?: NotionRowProperty | null,
  half?: 'start' | 'end'
): ImportedValue | null | undefined {
  const value = (raw || property?.text || '').trim();
  if (type === 'date' && half) {
    const pick = (text?: string | null) => {
      if (!text) return undefined;
      const span = splitDateRange(text);
      // A row that holds a single date has no second end. It belongs to the
      // start, and the end column stays empty rather than repeating it.
      if (!span) return half === 'start' ? text.trim() : null;
      return span[half];
    };
    const source = pick(property?.date ?? property?.text);
    const csv = pick(raw.trim() || undefined);
    const chosen = source === undefined ? csv : source;
    if (chosen === null || chosen === undefined)
      return chosen === null ? null : value ? undefined : null;
    const date = readDate(chosen);
    const fromCsv = csv && csv !== chosen ? readDate(csv) : undefined;
    return fromCsv && fromCsv !== date ? undefined : date;
  }
  if (type === 'text') return raw;
  if (type === 'boolean' && property?.checked !== undefined) {
    const csv = raw.trim();
    if (
      (/^(true|yes)$/i.test(csv) && !property.checked) ||
      (/^(false|no)$/i.test(csv) && property.checked)
    )
      return undefined;
    return property.checked;
  }
  if (type === 'date') {
    const html = property?.date || property?.text;
    if (!html) return value ? readDate(value) : null;
    const date = readDate(html);
    const csv = readDate(raw.trim());
    return csv && csv !== date ? undefined : date;
  }
  if (type === 'select' || type === 'multi_select') {
    const names = property?.tags.map(({ name }) => name) ?? [];
    if (names.length > 0) {
      const csv = raw.trim();
      if (csv && csv !== names.join(', ') && csv !== names.join(','))
        return undefined;
      return type === 'multi_select'
        ? names
        : names.length === 1
          ? names[0]
          : undefined;
    }
    if (!value) return null;
    // A CSV separator is also a valid character in an option name.
    if (type === 'multi_select')
      return value.includes(',') ? undefined : [value];
    return value;
  }
  if (!value) return null;
  if (type === 'number') {
    const number = Number(value);
    return /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value) &&
      Number.isFinite(number) &&
      (!Number.isInteger(number) || Number.isSafeInteger(number))
      ? number
      : undefined;
  }
  if (/^(true|yes)$/i.test(value)) return true;
  if (/^(false|no)$/i.test(value)) return false;
  return undefined;
}

type PlannedColumn = {
  column: number;
  name: string;
  field: FieldAttributes;
  options?: Map<string, SelectOptionAttributes>;
  // Which end of a Notion date span this column carries, when one property
  // was split into a start and an end.
  half?: 'start' | 'end';
};

export function planNotionFields(
  headings: readonly string[],
  rows: readonly NotionImportRow[],
  warnings: Set<string>,
  databaseName: string,
  onFallback?: (name: string) => void
) {
  let index: string | null = null;
  const fallbackColumns: string[] = [];
  const headingsSeen = new Set<string>();
  const duplicateHeadings = new Set<string>();
  for (const heading of headings) {
    const name = heading.trim().normalize('NFC');
    if (headingsSeen.has(name)) duplicateHeadings.add(name);
    headingsSeen.add(name);
  }
  const columns = headings
    .slice(1)
    .flatMap<PlannedColumn>((heading, offset) => {
      const column = offset + 1;
      const name = heading.trim().normalize('NFC');
      const id = generateId(IdType.Field);
      index = generateFractionalIndex(index, null);
      const common = { id, name: heading || `Column ${column + 1}`, index };
      const evidence = new Set<ImportedType | 'unsupported'>(
        rows.flatMap(({ properties }) => {
          const property = properties?.get(name);
          return property
            ? [propertyType(property)]
            : property === null
              ? ['unsupported']
              : [];
        })
      );
      const [candidate] = evidence;
      if (!candidate || candidate === 'text') {
        if (evidence.size > 1) fallbackColumns.push(common.name);
        return [{ column, name, field: { ...common, type: 'text' } }];
      }
      // A span needs two date fields, so it is settled before the check below,
      // which sees the arrow in the middle, reads no date and falls back.
      if (
        candidate === 'date' &&
        evidence.size === 1 &&
        !duplicateHeadings.has(name) &&
        rows.some((row) => {
          const property = row.properties?.get(name);
          return !!splitDateRange(
            property?.date ?? property?.text ?? row.values?.[column] ?? ''
          );
        }) &&
        (['start', 'end'] as const).every((half) =>
          rows.every(
            (row) =>
              readValue(
                'date',
                row.values?.[column] ?? '',
                row.properties?.get(name),
                half
              ) !== undefined
          )
        )
      ) {
        const endIndex = generateFractionalIndex(index, null);
        index = endIndex;
        return [
          { column, name, half: 'start', field: { ...common, type: 'date' } },
          {
            column,
            name,
            half: 'end',
            field: {
              id: generateId(IdType.Field),
              name: common.name + '(終了)',
              index: endIndex,
              type: 'date',
            },
          },
        ];
      }
      if (
        evidence.size !== 1 ||
        candidate === 'unsupported' ||
        duplicateHeadings.has(name) ||
        rows.some(
          (row) =>
            readValue(
              candidate,
              row.values?.[column] ?? '',
              row.properties?.get(name)
            ) === undefined
        )
      ) {
        fallbackColumns.push(common.name);
        return [{ column, name, field: { ...common, type: 'text' } }];
      }
      if (candidate !== 'select' && candidate !== 'multi_select')
        return [{ column, name, field: { ...common, type: candidate } }];

      const options = new Map<string, SelectOptionAttributes>();
      const colors = new Map<string, string>();
      for (const row of rows) {
        for (const tag of row.properties?.get(name)?.tags ?? []) {
          if (tag.color && /^[a-z]+$/.test(tag.color) && !colors.has(tag.name))
            colors.set(tag.name, tag.color === 'default' ? 'gray' : tag.color);
        }
      }
      let optionIndex: string | null = null;
      for (const row of rows) {
        const value = readValue(
          candidate,
          row.values?.[column] ?? '',
          row.properties?.get(name)
        );
        for (const option of typeof value === 'string'
          ? [value]
          : Array.isArray(value)
            ? value
            : []) {
          if (options.has(option)) continue;
          optionIndex = generateFractionalIndex(optionIndex, null);
          const id = generateId(IdType.SelectOption);
          options.set(option, {
            id,
            name: option,
            index: optionIndex,
            color: colors.get(option) ?? 'gray',
          });
        }
      }
      return [
        {
          column,
          name,
          options,
          field: {
            ...common,
            type: candidate,
            options: Object.fromEntries(
              [...options.values()].map((option) => [option.id, option])
            ),
          },
        },
      ];
    });
  if (fallbackColumns.length) {
    fallbackColumns.forEach((name) => onFallback?.(name));
    warnings.add(
      `${databaseName}: kept ${fallbackColumns.join(', ')} as text because the exported types or values were ambiguous or unsupported.`
    );
  }
  return columns;
}

export function buildNotionRecordFields(
  columns: readonly PlannedColumn[],
  row: NotionImportRow
): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = {};
  for (const { column, name, field, options, half } of columns) {
    const raw = row.values?.[column] ?? '';
    if (field.type === 'text') {
      const source = row.properties?.get(name);
      fields[field.id] = { type: 'text', value: raw || source?.text || '' };
    } else if (field.type === 'select' || field.type === 'multi_select') {
      const value = readValue(field.type, raw, row.properties?.get(name));
      if (typeof value === 'string')
        fields[field.id] = { type: 'string', value: options!.get(value)!.id };
      else if (Array.isArray(value))
        fields[field.id] = {
          type: 'string_array',
          value: [...new Set(value.map((option) => options!.get(option)!.id))],
        };
    } else if (
      field.type === 'date' ||
      field.type === 'boolean' ||
      field.type === 'number'
    ) {
      const value = readValue(field.type, raw, row.properties?.get(name), half);
      if (typeof value === 'string')
        fields[field.id] = { type: 'string', value };
      if (typeof value === 'boolean')
        fields[field.id] = { type: 'boolean', value };
      if (typeof value === 'number')
        fields[field.id] = { type: 'number', value };
    }
  }
  return fields;
}

export function createNotionBoard(
  columns: readonly PlannedColumn[],
  parentId: string
): DatabaseViewAttributes | undefined {
  const group = columns.find(
    ({ field }) =>
      (field.type === 'select' || field.type === 'multi_select') &&
      Object.keys(field.options ?? {}).length > 0
  );
  if (!group) return undefined;
  return {
    type: 'database_view',
    parentId,
    layout: 'board',
    name: `Board by ${group.field.name}`,
    groupBy: group.field.id,
    index: generateFractionalIndex('a0', null),
  };
}
