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

// Notion exports a range as "January 1, 2026 → January 5, 2026".
function readDateRange(
  raw: string,
  property?: NotionRowProperty | null
): { start: string; end: string } | null | undefined {
  const texts = [raw, property?.text ?? '']
    .map((text) => text.trim())
    .filter(Boolean);
  if (!texts.some((text) => text.includes('→'))) return null;
  // A date-only column cannot retain a timed range's instant or timezone.
  if (texts.some((text) => /T\d{2}:\d{2}/i.test(text))) return undefined;
  const [first, ...rest] = texts.map((text) => {
    const [start, end, ...more] = text
      .split('→')
      .map((part) => readDate(part.trim()));
    return start && end && more.length === 0 && start <= end
      ? { start, end }
      : undefined;
  });
  if (!first) return undefined;
  if (
    (property?.date && readDate(property.date) !== first.start) ||
    (property?.dateEnd && readDate(property.dateEnd) !== first.end)
  )
    return undefined;
  return rest.every((e) => e?.start === first.start && e.end === first.end)
    ? first
    : undefined;
}

function readValue(
  type: ImportedType,
  raw: string,
  property?: NotionRowProperty | null
): ImportedValue | null | undefined {
  const value = (raw || property?.text || '').trim();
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
    const range = readDateRange(raw, property);
    if (range !== null) return range?.start;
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
  /** Every exported row that names this column's type calls it text. */
  isSourceText?: boolean;
  /** Holds the last day of the date ranges in this column. */
  isRangeEnd?: boolean;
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
  const rangeEnds: PlannedColumn[] = [];
  const columns = headings.slice(1).map<PlannedColumn>((heading, offset) => {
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
      return {
        column,
        name,
        field: { ...common, type: 'text' },
        ...(candidate && evidence.size === 1 && { isSourceText: true }),
      };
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
      return { column, name, field: { ...common, type: 'text' } };
    }
    if (
      candidate === 'date' &&
      rows.some((row) =>
        readDateRange(row.values?.[column] ?? '', row.properties?.get(name))
      )
    ) {
      // A date column here holds one day, so the last day gets its own. Kept
      // as text when that name is taken, rather than dropping the last day.
      const endName = common.name + '(終了)';
      if (headingsSeen.has(endName.trim().normalize('NFC'))) {
        fallbackColumns.push(common.name);
        return { column, name, field: { ...common, type: 'text' } };
      }
      index = generateFractionalIndex(index, null);
      rangeEnds.push({
        column,
        name,
        isRangeEnd: true,
        field: {
          id: generateId(IdType.Field),
          name: endName,
          index,
          type: 'date',
        },
      });
    }
    if (candidate !== 'select' && candidate !== 'multi_select')
      return { column, name, field: { ...common, type: candidate } };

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
    return {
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
    };
  });
  if (fallbackColumns.length) {
    fallbackColumns.forEach((name) => onFallback?.(name));
    warnings.add(
      `${databaseName}: kept ${fallbackColumns.join(', ')} as text because the exported types or values were ambiguous or unsupported.`
    );
  }
  // After the others, so a column's place still follows its heading's.
  return [...columns, ...rangeEnds];
}

export function buildNotionRecordFields(
  columns: readonly PlannedColumn[],
  row: NotionImportRow
): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = {};
  for (const { column, name, field, options, isRangeEnd } of columns) {
    const raw = row.values?.[column] ?? '';
    if (isRangeEnd) {
      const range = readDateRange(raw, row.properties?.get(name));
      if (range) fields[field.id] = { type: 'string', value: range.end };
    } else if (field.type === 'text') {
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
      const value = readValue(field.type, raw, row.properties?.get(name));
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
