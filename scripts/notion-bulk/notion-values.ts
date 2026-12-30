// The values an export leaves out. A workspace export has no column for a
// relation, a formula or a rollup, not even a heading, so they are read from
// Notion on their own and joined to the exported rows here, by the ID of the
// row and never by its title.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod/v4';

import type { NotionDatabase } from './notion-rows';

const id = z.string().regex(/^[0-9a-f]{32}$/);
const dateSchema = z
  .object({ start: z.string().nullable(), end: z.string().nullish() })
  .nullable();
const formulaSchema = z.object({
  type: z.string(),
  string: z.string().nullish(),
  number: z.number().nullish(),
  boolean: z.boolean().nullish(),
  date: dateSchema.optional(),
});
const itemSchema = z.object({
  type: z.string(),
  text: z.string().optional(),
  people: z.array(z.object({ name: z.string() })).optional(),
  names: z.array(z.string()).optional(),
  name: z.string().nullish(),
  ids: z.array(z.string()).optional(),
  formula: formulaSchema.optional(),
  prefix: z.string().nullish(),
  number: z.number().nullish(),
  date: dateSchema.optional(),
  checkbox: z.boolean().nullish(),
  url: z.string().nullish(),
  email: z.string().nullish(),
  phone_number: z.string().nullish(),
  created_time: z.string().nullish(),
  last_edited_time: z.string().nullish(),
  unread: z.boolean().optional(),
});
const valueSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('relation'),
    ids: z.array(id),
    complete: z.boolean(),
  }),
  z.object({
    type: z.literal('formula'),
    formula: formulaSchema,
    complete: z.boolean(),
  }),
  z.object({
    type: z.literal('rollup'),
    rollup: z.object({
      type: z.string(),
      function: z.string().nullish(),
      number: z.number().nullish(),
      date: dateSchema.optional(),
      array: z.array(itemSchema).optional(),
    }),
    complete: z.boolean(),
  }),
]);
const tableSchema = z.object({
  id,
  columns: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      type: z.string(),
      options: z.array(z.string()).optional(),
      settings: z.record(z.string(), z.unknown()).optional(),
    })
  ),
  rows: z.array(
    z.object({
      id,
      title: z.string(),
      values: z.record(z.string(), valueSchema),
    })
  ),
});
export const valuesFileSchema = z.object({
  format: z.literal(1),
  id,
  readAt: z.string(),
  /** What Notion answered. Anything but 200 leaves `tables` empty. */
  status: z.number(),
  tables: z.array(tableSchema),
});

export type NotionValuesFile = z.input<typeof valuesFileSchema>;
type Value = z.infer<typeof valueSchema>;
export type NotionTable = z.infer<typeof tableSchema> & { readAt: string };
type Table = NotionTable;
type Column = Table['columns'][number];
/** The tables that were read, by ID. */
export type NotionValues = ReadonlyMap<string, Table>;

const plainId = (columnId: string) => {
  try {
    return decodeURIComponent(columnId);
  } catch {
    return columnId;
  }
};

export const isValueColumn = ({ type }: { type: string }) =>
  type === 'relation' || type === 'formula' || type === 'rollup';

export function notionValues(
  files: Iterable<z.infer<typeof valuesFileSchema>>
): NotionValues {
  const tables = new Map<string, Table>();
  for (const { id: database, readAt, tables: read } of files)
    for (const table of read)
      // The export names a database of one table by the database.
      tables.set(read.length === 1 ? database : table.id, { ...table, readAt });
  return tables;
}

/** A table that is in more than one folder is taken from the last of them. */
export async function readNotionValues(
  folders: readonly string[]
): Promise<NotionValues> {
  const files = [];
  for (const folder of folders)
    for (const name of (await readdir(folder)).sort())
      if (name.endsWith('.json'))
        files.push(
          valuesFileSchema.parse(
            JSON.parse(await readFile(join(folder, name), 'utf8'))
          )
        );
  return notionValues(files);
}

/** What Notion says of every column of a table, as the planner takes it. */
export const valueFields = (table: Table): NotionDatabase['fields'] =>
  Object.fromEntries(
    table.columns.map(({ id, name, type, options, settings }) => {
      const text = (key: string) => String(settings?.[key] ?? '');
      return [
        name,
        {
          type,
          ...(options && { options }),
          ...(type === 'formula' && { expression: text('expression') }),
          ...(type === 'rollup' && {
            rollup: {
              relation: text('relation_property_name'),
              target: text('rollup_property_name'),
              function: text('function'),
            },
          }),
          id,
        },
      ];
    })
  );

/**
 * The IDs an export may have given the database a relation points at. One of
 * several tables is exported by the ID of the table, not of its database.
 */
export const relatedDatabases = ({ type, settings }: Column) =>
  type === 'relation'
    ? [settings?.data_source_id, settings?.database_id]
        .filter((related) => typeof related === 'string')
        .map((related) => related.replaceAll('-', '').toLowerCase())
    : [];

/** A row of the plan, by the ID Notion gives it. */
export type HeldRow = { name: string };

export type AddedCells = {
  column: Column;
  /** By the ID of the row. Rows that Notion no longer had are left out. */
  cells: Map<string, string>;
};

/**
 * A result that may hold words of a row this import does not have. It is
 * reported where the import runs, and not written into the row.
 */
export type WithheldResult = { rowId: string; column: string; value: string };

/** Writes the values as cells, the way an export with them would. */
export function createValueWriter(
  values: NotionValues,
  held: ReadonlyMap<string, HeldRow>,
  timeZone?: string
) {
  const clock = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
  });
  const moment = (value: string) =>
    /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : clock.format(new Date(value));
  const date = (value: z.infer<typeof dateSchema> | undefined) =>
    [value?.start, value?.end]
      .filter((at): at is string => !!at)
      .map(moment)
      .join(' → ');
  const yesNo = (value: boolean | null | undefined) =>
    value === true ? 'Yes' : value === false ? 'No' : '';
  const formula = (value: z.infer<typeof formulaSchema> | undefined) => {
    switch (value?.type) {
      case 'string':
        return value.string ?? '';
      case 'number':
        return String(value.number ?? '');
      case 'boolean':
        return yesNo(value.boolean);
      case 'date':
        return date(value.date);
      default:
        return '';
    }
  };
  const item = (value: z.infer<typeof itemSchema>): string => {
    switch (value.type) {
      case 'relation':
        return (value.ids ?? [])
          .flatMap((row) => held.get(row)?.name ?? [])
          .join(', ');
      case 'formula':
        return formula(value.formula);
      case 'date':
        return date(value.date);
      case 'checkbox':
        return yesNo(value.checkbox);
      case 'number':
        return String(value.number ?? '');
      case 'unique_id':
        return [value.prefix, value.number]
          .filter((part) => part !== null && part !== undefined && part !== '')
          .join('-');
      case 'created_time':
      case 'last_edited_time':
        return value[value.type] ? moment(value[value.type]!) : '';
      case 'url':
      case 'email':
      case 'phone_number':
        return value[value.type] ?? '';
      default:
        return (
          value.text ??
          value.name ??
          value.names?.join(', ') ??
          value.people?.map(({ name }) => name).join(', ') ??
          ''
        );
    }
  };
  const namesNothing = ({
    type,
    formula: result,
  }: z.infer<typeof itemSchema>) =>
    /^(?:number|checkbox|date|created_time|last_edited_time|unique_id)$/.test(
      type
    ) ||
    (type === 'formula' && result?.type !== 'string');
  const rollup = (value: Extract<Value, { type: 'rollup' }>['rollup']) => {
    if (value.type === 'array')
      return (value.array ?? []).map(item).filter(Boolean).join(', ');
    if (value.type === 'date') return date(value.date);
    if (typeof value.number !== 'number') return '';
    return value.function?.startsWith('percent_')
      ? Number((value.number * 100).toFixed(4)) + '%'
      : String(value.number);
  };

  const rows = new Map<
    string,
    { table: Table; values: Readonly<Record<string, Value>> }
  >();
  for (const table of values.values())
    for (const row of table.rows)
      rows.set(row.id, { table, values: row.values });
  const related = (rowId: string, columnId?: string) =>
    Object.entries(rows.get(rowId)?.values ?? {}).flatMap(([key, value]) =>
      value.type === 'relation' && (columnId ?? key) === key ? value.ids : []
    );
  const pointsOutside = (rowId: string) =>
    related(rowId).some((target) => !held.has(target));
  const setting = (column: Column | undefined, name: string) => {
    const value = column?.settings?.[name];
    return typeof value === 'string' ? value : undefined;
  };
  const readings = new Map<Column, Column[]>();
  /**
   * The relations and rollups a formula reads, through other formulas as
   * well. An expression names a column by its name or by its ID. Finding
   * either anywhere in it may take in one it does not read, never miss one.
   */
  const readBy = (table: Table, column: Column): Column[] => {
    const known = readings.get(column);
    if (known) return known;
    const found = new Set<Column>();
    const visited = new Set([column]);
    for (const current of visited) {
      const expression = setting(current, 'expression');
      for (const other of table.columns) {
        if (!isValueColumn(other)) continue;
        if (
          expression !== undefined &&
          !expression.includes(other.name) &&
          !expression.includes(JSON.stringify(other.name).slice(1, -1)) &&
          !expression.includes(':' + other.id + ':') &&
          !expression.includes(
            ':' + encodeURIComponent(plainId(other.id)) + ':'
          )
        )
          continue;
        if (other.type === 'formula') visited.add(other);
        else found.add(other);
      }
    }
    readings.set(column, [...found]);
    return [...found];
  };
  /**
   * Whether the words of a result can come from a row this import does not
   * hold. A number, a date or a checkbox names no row. A rollup reads one
   * relation, whose rows are known; what it reads there can be a result of
   * its own. A formula that reads a relation can go on to the relations of
   * those rows, so theirs count too.
   */
  const mayNameOthers = (
    rowId: string,
    column: Column,
    seen: ReadonlySet<string> = new Set()
  ): boolean => {
    const key = rowId + ' ' + column.id;
    const row = rows.get(rowId);
    const value = row?.values[column.id];
    if (!row || !value || seen.has(key)) return false;
    const path = new Set(seen).add(key);
    if (value.type === 'formula')
      return (
        value.formula.type === 'string' &&
        !!value.formula.string &&
        readBy(row.table, column).some((read) =>
          read.type === 'rollup'
            ? mayNameOthers(rowId, read, path)
            : related(rowId, read.id).some(
                (target) => !held.has(target) || pointsOutside(target)
              )
        )
      );
    if (value.type !== 'rollup' || value.rollup.type !== 'array') return false;
    const items = value.rollup.array ?? [];
    // Rows shown by a rollup of relations are named by their IDs.
    if (items.some(({ ids }) => ids?.some((target) => !held.has(target))))
      return true;
    if (!items.some((part) => !namesNothing(part) && item(part))) return false;
    const through = setting(column, 'relation_property_id');
    // Without the relation it reads, every one of the row counts.
    const targets = related(
      rowId,
      through !== undefined && row.values[through] ? through : undefined
    );
    if (targets.some((target) => !held.has(target))) return true;
    const read = setting(column, 'rollup_property_id');
    return targets.some((target) => {
      const other = rows
        .get(target)
        ?.table.columns.find((candidate) => candidate.id === read);
      return !!other && mayNameOthers(target, other, path);
    });
  };

  return {
    /**
     * The columns of a table that its export does not have. A relation is
     * written by the IDs of its rows alone, a row that is not in this import
     * included: the planner leaves that one out and reports it.
     */
    missing(
      table: Table,
      headings: readonly string[],
      onWithheld: (withheld: WithheldResult) => void
    ): AddedCells[] {
      const name = (text: string) => text.trim().normalize('NFC');
      const exported = new Set(headings.map(name));
      return table.columns
        .filter(
          (column) => isValueColumn(column) && !exported.has(name(column.name))
        )
        .map((column) => {
          const cells = new Map<string, string>();
          for (const row of table.rows) {
            const value = row.values[column.id];
            if (!value) continue;
            if (value.type === 'relation') {
              cells.set(
                row.id,
                value.ids
                  .map((target) =>
                    held.has(target)
                      ? `(${target}.html)`
                      : `${target} (${target}.html)`
                  )
                  .join(', ')
              );
              continue;
            }
            const text =
              value.type === 'formula'
                ? formula(value.formula)
                : rollup(value.rollup);
            if (mayNameOthers(row.id, column)) {
              onWithheld({ rowId: row.id, column: column.name, value: text });
              cells.set(row.id, '');
            } else cells.set(row.id, text);
          }
          return { column, cells };
        });
    },
  };
}
