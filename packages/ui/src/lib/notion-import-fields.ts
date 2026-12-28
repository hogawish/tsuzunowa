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
import {
  hasRelatedRows,
  readRollup,
  type RollupNames,
} from './notion-import-rollups';

export type NotionImportRow = {
  path?: string;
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
  // When the row was made, and when it was last touched, as Notion recorded
  // them. They go in an ordinary date column: the app's own created_at and
  // updated_at read the row's history here, which is the import, so they
  // would show the day the import ran instead of the day of the work.
  created_time: 'date',
  last_edited_time: 'date',
} as const;
type ImportedType = (typeof notionTypes)[keyof typeof notionTypes];
type ImportedValue = string | number | boolean | string[];

/**
 * What Notion calls a column, where the import can build that column from
 * the schema alone. A CSV cannot tell a web address, an email address or a
 * phone number from any other text, so those three only ever arrive here.
 * Types whose value lives outside the row — people, relations, rollups,
 * formulas and files — are left out: the schema names them, but the
 * exported cell does not carry what they hold.
 */
const apiTypes = {
  select: 'select',
  status: 'select',
  multi_select: 'multi_select',
  number: 'number',
  date: 'date',
  created_time: 'date',
  last_edited_time: 'date',
  checkbox: 'boolean',
  url: 'url',
  email: 'email',
  phone_number: 'phone',
  rich_text: 'text',
  title: 'text',
  // Settled on its own, below: a relation names rows, and the rows it names
  // have IDs only once the whole plan has them.
  relation: 'relation',
} as const;
type ApiType = (typeof apiTypes)[keyof typeof apiTypes];

/**
 * A row this column points at, and the database it lives in. The import
 * knows both only once every row has its ID, which is why a relation is
 * settled after the rest of the plan and not while a cell is read.
 */
export type RelationTarget = { recordId: string; databaseId: string };

/**
 * A row a relation cell names that the column was not made to point at.
 * The name is not written into the record: whoever reads this database may
 * have no sight of what it names, and a name, a path and an ID are readable
 * by anyone the row is shared with. It is reported where the import runs
 * instead, to the person running it.
 */
export type WithheldRelation = {
  /** The row whose cell it is; the caller knows how to name it. */
  row: NotionImportRow;
  /** The column, as the export headed it. */
  name: string;
  /** The cell as the export wrote it. */
  value: string;
  /** The row it names, as the export wrote that name. */
  target: string;
  reason: 'not-found' | 'other-database' | 'not-checked';
  /** Set when the cell is a rollup and not the relation itself. */
  rollup?: true;
};

/**
 * Where the rows a relation cell names are to be found. The export writes
 * each as a page in the same archive, so the import looks it up by the
 * path the cell points at, from the row the cell is in.
 */
export type RelationLookup = (
  row: NotionImportRow,
  href: string
) => RelationTarget | undefined;

/**
 * Notion writes a relation cell as the row's name and the file it was
 * exported to: "Some row (Folder/Some%20row%20<id>.html)", several of them
 * joined by ", ". The name alone cannot find a row, since two rows may
 * share one; the file can.
 */
export function readRelationTargets(raw: string) {
  const targets: { name: string; href?: string }[] = [];
  // The file is the only part with no spaces in it: the export writes a
  // space as %20 but leaves a bracket in a page's name exactly as it is,
  // and may leave it unclosed. So the file is read as the run of
  // non-space characters ending in .html that opens after a space, and
  // everything before that is the name, brackets and commas and all.
  const pattern = new RegExp(String.raw`(^|\s)\(([^\s]+\.html)\)`, 'g');
  const separator = new RegExp(String.raw`^\s*,\s*`);
  let at = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw))) {
    targets.push({
      name: raw
        .slice(at, match.index + match[1]!.length)
        .replace(separator, '')
        .trim(),
      href: match[2],
    });
    at = pattern.lastIndex;
  }
  // A name with no file after it: the export named a row it did not write.
  const rest = raw.slice(at).replace(separator, '').trim();
  if (rest) targets.push({ name: rest });
  return targets;
}

/** A column as Notion's own schema describes it. */
export type NotionApiField = {
  type: string;
  options?: readonly string[];
  /** The database here that a relation points at, where that is known. */
  databaseId?: string;
};

const plainTypes = ['url', 'email', 'phone'] as const;
const isPlain = (type: ApiType): type is (typeof plainTypes)[number] =>
  (plainTypes as readonly string[]).includes(type);

/**
 * The cell, read as the column's type. `null` is an empty cell and
 * `undefined` a cell this type cannot hold, which is what decides whether
 * the original text has to be kept beside it.
 */
function readTypedValue(
  type: ApiType,
  raw: string,
  property?: NotionRowProperty | null,
  zone?: ImportZone,
  /** The options the column is known to have, for a cell without tags. */
  known?: ReadonlySet<string>
): ImportedValue | null | undefined {
  if (isPlain(type)) return (raw || property?.text || '').trim() || null;
  // A relation is not a value to be read: it names rows, and they are found
  // where the column is built, from the file each name is followed by. Saying
  // the cell cannot be held is the safe answer, since it keeps the text.
  if (type === 'relation') return undefined;
  return readValue(type, raw, property, zone, known);
}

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

/**
 * Where a cell's wall clock is to be read. Notion writes a time of day with
 * no zone after it, as the clock the workspace showed, so something has to
 * say which clock that was. Left out, the machine running the import says,
 * which is right only where that machine stands with the workspace.
 */
export type ImportZone = string | undefined;

/** How far a zone is from UTC at an instant, in milliseconds. */
function zoneOffset(zone: string, at: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(at));
  const part = (type: string) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  return (
    Date.UTC(
      part('year'),
      part('month') - 1,
      part('day'),
      part('hour'),
      part('minute'),
      part('second')
    ) - at
  );
}

/**
 * The instant a wall clock named, in a zone. The offset is asked for twice:
 * the first answer is the offset at the wrong instant, and the two differ
 * across a change of clock.
 */
function instantInZone(wall: string, zone: string) {
  const guess = Date.parse(wall + 'Z');
  if (!Number.isFinite(guess)) return undefined;
  const instant = guess - zoneOffset(zone, guess - zoneOffset(zone, guess));
  return Number.isFinite(instant) ? new Date(instant).toISOString() : undefined;
}

/** A time of day with nothing after it to say which clock it is. */
export const zonelessTime = (raw: string) =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw.trim());

/**
 * The zone written after a time of day, as in "5:42 PM (GMT+9)", as an ISO
 * offset. Left out, there is none; `null` is one this cannot read.
 */
function writtenOffset(text = '') {
  const mark = /\d:\d{2}(?:\s*[ap]m)?\s*\(([^)]*)\)/i.exec(text)?.[1];
  if (mark === undefined) return undefined;
  const offset = /^(?:UTC|GMT)(?:([+-])(\d{1,2})(?::([0-5]\d))?)?$/i.exec(
    mark.trim()
  );
  if (!offset || Number(offset[2] ?? 0) > 14) return null;
  return offset[1]
    ? offset[1] + offset[2]!.padStart(2, '0') + ':' + (offset[3] ?? '00')
    : 'Z';
}

/**
 * A date as a cell shows it, in ISO form: "March 27, 2023" or "2023/03/27",
 * alone or with a time on either clock. A day first or a month first, as in
 * 02/03/2026, does not say which it is, so it is not read.
 */
function shownDate(raw: string) {
  const match =
    /^@?\s*(?:([a-z]+)\s+(\d{1,2}),\s*(\d{4})|(\d{4})\/(\d{1,2})\/(\d{1,2}))(?:\s+(\d{1,2}):([0-5]\d)(?:\s*([ap])m)?(?:\s*\([^)]*\))?)?$/i.exec(
      raw
    );
  if (!match) return undefined;
  const [, name, nameDay, nameYear, year, month, day, hour, minute, half] =
    match;
  const named = name?.toLowerCase();
  const index = named
    ? englishMonths.findIndex(
        (known) => named === known || named === known.slice(0, 3)
      )
    : Number(month) - 1;
  if (index < 0) return undefined;
  const two = (value: string | number) => String(value).padStart(2, '0');
  const date = [nameYear ?? year, two(index + 1), two((nameDay ?? day)!)].join(
    '-'
  );
  if (hour === undefined) return date;
  let hours = Number(hour);
  if (half) {
    if (hours < 1 || hours > 12) return undefined;
    // 12 AM is midnight and 12 PM is noon.
    hours = (hours % 12) + (half.toLowerCase() === 'p' ? 12 : 0);
  }
  return hours > 23 ? undefined : `${date}T${two(hours)}:${minute}`;
}

function readDate(
  raw: string,
  zone?: ImportZone,
  offset: string | null | undefined = writtenOffset(raw)
) {
  // Whose clock it is was written, and could not be read.
  if (offset === null) return undefined;
  raw = shownDate(raw) ?? raw;
  // Notion writes a time of day with no zone after it, as the wall clock the
  // workspace showed: 2026-03-27T17:42. Refused, the whole column falls back
  // to text; read as UTC, every such cell moves by the offset. It is read
  // where the import runs, which is where the workspace it came from is.
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(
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
  if (zonelessTime(raw)) {
    if (offset) raw += offset;
    else if (zone) return instantInZone(raw, zone);
  }
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

// Notion exports a range as "January 1, 2026 → January 5, 2026".
function readDateRange(
  raw: string,
  property?: NotionRowProperty | null,
  zone?: ImportZone
): { start: string; end: string } | null | undefined {
  const texts = [raw, property?.text ?? '']
    .map((text) => text.trim())
    .filter(Boolean);
  if (!texts.some((text) => text.includes('→'))) return null;
  // A date-only column cannot retain a timed range's instant or timezone.
  if (texts.some((text) => /\d:\d{2}/.test(text))) return undefined;
  const [first, ...rest] = texts.map((text) => {
    const [start, end, ...more] = text
      .split('→')
      .map((part) => readDate(part.trim(), zone));
    return start && end && more.length === 0 && start <= end
      ? { start, end }
      : undefined;
  });
  if (!first) return undefined;
  if (
    (property?.date && readDate(property.date, zone) !== first.start) ||
    (property?.dateEnd && readDate(property.dateEnd, zone) !== first.end)
  )
    return undefined;
  return rest.every((e) => e?.start === first.start && e.end === first.end)
    ? first
    : undefined;
}

/**
 * The days of a range that has a time in it, which a date column can show
 * while the text with its times is kept beside it. The days are taken as they
 * are written, so no clock moves them. A last day only where it is another
 * day, since a column that is not a day long needs none.
 */
function timedRangeDays(
  raw: string,
  property?: NotionRowProperty | null
): { start: string; end?: string } | undefined {
  const texts = [raw, property?.text ?? '']
    .map((text) => text.trim())
    .filter((text) => text.includes('→') && /\d:\d{2}/.test(text));
  const day = (text: string) => readDate(shownDate(text)?.slice(0, 10) ?? '');
  const [first, ...rest] = texts.map((text) => {
    const [from, to, ...more] = text.split('→').map((part) => part.trim());
    const start = day(from!);
    // The second half of a range within one day is only its time.
    const end =
      to && /^\d{1,2}:[0-5]\d(?:\s*[ap]m)?(?:\s*\([^)]*\))?$/i.test(to)
        ? start
        : day(to ?? '');
    return start && end && !more.length && start <= end
      ? { start, end }
      : undefined;
  });
  if (
    !first ||
    rest.some((e) => e?.start !== first.start || e.end !== first.end) ||
    (property?.date && property.date.slice(0, 10) !== first.start.slice(0, 10))
  )
    return undefined;
  return first.end === first.start ? { start: first.start } : first;
}

function readValue(
  type: ImportedType,
  raw: string,
  property?: NotionRowProperty | null,
  zone?: ImportZone,
  /** The options the column is known to have, for a cell without tags. */
  known?: ReadonlySet<string>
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
    const range = readDateRange(raw, property, zone);
    if (range !== null) return range?.start;
    const html = property?.date || property?.text;
    if (!html) return value ? readDate(value, zone) : null;
    // Only one of the two may name the zone: the datetime of the HTML never
    // does, whatever the text beside it says.
    const csvOffset = writtenOffset(raw);
    const offset = csvOffset ?? writtenOffset(property?.text);
    if (csvOffset === null || offset === null) return undefined;
    const date = readDate(html, zone, offset);
    const csv = readDate(raw.trim(), zone, offset);
    // A CSV shows a time to the minute, and the HTML may hold its seconds.
    const same = shownDate(raw.trim())?.includes('T')
      ? csv?.slice(0, 16) === date?.slice(0, 16)
      : csv === date;
    return csv && !same ? undefined : date;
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
    // A CSV separator is also a valid character in an option name, so the
    // cell is only split where that gives options the column has.
    if (type === 'multi_select') {
      if (!value.includes(',')) return [value];
      const parts = value.split(',').map((part) => part.trim());
      return known &&
        parts.every((part) => known.has(part)) &&
        ![...known].some((name) => name.includes(','))
        ? parts
        : undefined;
    }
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
  /**
   * Holds the original text of the cells the column beside it could not
   * hold, and the type that column was read as.
   */
  keepsTextFor?: ApiType;
  /**
   * Set on a relation column: the database its rows are in, and how a cell
   * of it finds them.
   */
  relation?: { databaseId?: string; lookup: RelationLookup };
  /** Set on a rollup: the names its cells are held to. */
  rollup?: RollupNames;
  /**
   * The clock the cells of this column were read on. It rides here so the
   * values built later cannot be read on a different one from the values
   * the column's own type was decided by.
   */
  zone?: ImportZone;
  /** The options a cell without tags may name, for the same reason. */
  known?: ReadonlySet<string>;
};

/** What the import did with a column the exported rows could not type. */
export type TypedFromApi = {
  name: string;
  type: ApiType;
  /** Cells the column's own type cannot hold, kept as text beside it. */
  unreadableRows: number;
};

export function planNotionFields(
  headings: readonly string[],
  rows: readonly NotionImportRow[],
  warnings: Set<string>,
  databaseName: string,
  onFallback?: (name: string) => void,
  /** Notion's own schema for this database, by column name. */
  apiFields?: Readonly<Record<string, NotionApiField>>,
  onTypedFromApi?: (typed: TypedFromApi) => void,
  /** The clock to read a time of day on. The machine's, left out. */
  zone?: ImportZone,
  /** Told once, when no clock was named and a cell needed one. */
  onZonelessTime?: () => void,
  /**
   * How a relation cell finds the rows it names. Left out, a relation stays
   * the text the export wrote, which is what an import with no archive to
   * look in can do.
   */
  relationLookup?: RelationLookup,
  /**
   * Told of each row a relation cell names that its column was not made to
   * point at. Nothing of it reaches the record, so this is the only place
   * those names are kept, and it is read where the import runs.
   */
  onRelationWithheld?: (withheld: WithheldRelation) => void,
  /** The names a rollup is held to. Left out, a rollup stays as exported. */
  rollupNames?: RollupNames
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
  // Without a named clock the machine's own is used, and the same export
  // then imports differently on a machine set to another zone. Said once,
  // for the export, not for each column: it is the export that is short of
  // the answer, whatever any column is finally built as.
  if (!zone && onZonelessTime) {
    const isZoneless = (cell: string) => {
      const shown = shownDate(cell.trim());
      return !!shown && zonelessTime(shown) && !writtenOffset(cell);
    };
    const dateColumns = headings.flatMap((heading, column) => {
      const name = heading.trim().normalize('NFC');
      const type = apiFields?.[heading]?.type;
      return /^(?:date|created_time|last_edited_time)$/.test(type ?? '') ||
        rows.some(({ properties }) => {
          const property = properties?.get(name);
          return property && propertyType(property) === 'date';
        })
        ? [column]
        : [];
    });
    const anyZoneless = rows.some(
      (row) =>
        [...(row.properties?.values() ?? [])].some(
          (property) =>
            (property?.date && zonelessTime(property.date)) ||
            (property?.dateEnd && zonelessTime(property.dateEnd))
        ) ||
        dateColumns.some((column) => isZoneless(row.values?.[column] ?? ''))
    );
    if (anyZoneless) onZonelessTime();
  }
  const rangeEnds: PlannedColumn[] = [];
  const companions: PlannedColumn[] = [];
  const described = new Map<string, NotionApiField>();
  for (const [heading, field] of Object.entries(apiFields ?? {}))
    described.set(heading.trim().normalize('NFC'), field);
  const knownOptions = (name: string) =>
    new Set([
      ...(described.get(name)?.options ?? []),
      ...rows.flatMap(
        (row) => row.properties?.get(name)?.tags.map((tag) => tag.name) ?? []
      ),
    ]);
  /**
   * A date column here holds one day, so the last day of a range gets its
   * own. False when that name is taken: the column then stays text, rather
   * than dropping the last day.
   */
  const keepRangeEnds = (name: string, column: number, heading: string) => {
    if (
      !rows.some((row) => {
        const raw = row.values?.[column] ?? '';
        const property = row.properties?.get(name);
        return (
          readDateRange(raw, property, zone) ||
          timedRangeDays(raw, property)?.end
        );
      })
    )
      return true;
    const endName = heading + '(終了)';
    if (headingsSeen.has(endName.trim().normalize('NFC'))) return false;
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
    return true;
  };
  /**
   * The column as Notion's schema has it, for a column the exported rows
   * could not type on their own. A cell the type cannot hold keeps its
   * text in a column of its own, so widening the type never drops a value.
   */
  /**
   * A column of rows in another database. Every target is looked up by the
   * file the export wrote it to; a cell with a target that is not in the
   * export, or is in some other database, keeps its text beside the column
   * so the names are not lost.
   */
  const relationColumn = (
    name: string,
    column: number,
    common: { id: string; name: string; index: string },
    lookup: RelationLookup
  ): PlannedColumn | undefined => {
    const cells = rows.map((row) => ({
      row,
      targets: readRelationTargets(row.values?.[column] ?? ''),
    }));
    // A relation points at one database. Where Notion did not say which, the
    // first target that is found does. Anything found elsewhere is reported.
    let databaseId = described.get(name)?.databaseId;
    for (const { row, targets } of databaseId ? [] : cells) {
      for (const { href } of targets) {
        const found = href ? lookup(row, href) : undefined;
        if (found) {
          databaseId ??= found.databaseId;
          break;
        }
      }
      if (databaseId) break;
    }
    // Not one target of the whole column could be found: nothing says which
    // database this points at. The column is still the relation Notion says
    // it is, and stands empty — writing the names into it instead would put
    // them in front of everyone the rows are shared with.
    const relation = { databaseId, lookup };
    let unreadableRows = 0;
    for (const { row, targets } of cells) {
      const withheld = targets.filter(({ href }) => {
        const found = href && databaseId ? lookup(row, href) : undefined;
        return !found || found.databaseId !== databaseId;
      });
      if (!withheld.length) continue;
      unreadableRows++;
      for (const { name: target, href } of withheld)
        onRelationWithheld?.({
          row,
          name: common.name,
          value: row.values?.[column] ?? '',
          target,
          reason:
            databaseId && href && lookup(row, href)
              ? 'other-database'
              : 'not-found',
        });
    }
    onTypedFromApi?.({ name: common.name, type: 'relation', unreadableRows });
    return {
      column,
      name,
      relation,
      field: { ...common, type: 'relation', ...(databaseId && { databaseId }) },
    };
  };
  const typedFromApi = (
    name: string,
    column: number,
    common: { id: string; name: string; index: string }
  ): PlannedColumn | undefined => {
    const field = described.get(name);
    if (field?.type === 'relation')
      return relationLookup && !duplicateHeadings.has(name)
        ? relationColumn(name, column, common, relationLookup)
        : undefined;
    const type =
      field && Object.hasOwn(apiTypes, field.type)
        ? apiTypes[field.type as keyof typeof apiTypes]
        : undefined;
    // Text is where the column already is, so the schema adds nothing. Two
    // columns of one name cannot be told apart by name here either.
    if (!type || type === 'text' || duplicateHeadings.has(name)) return;
    const known = type === 'multi_select' ? knownOptions(name) : undefined;
    const cell = (row: NotionImportRow) =>
      readTypedValue(
        type,
        row.values?.[column] ?? '',
        row.properties?.get(name),
        zone,
        known
      );
    const unreadableRows = rows.filter((row) => cell(row) === undefined).length;
    // Not one cell reads as the type, as in a column of percentages. The typed
    // column would stand empty with every value in the one kept beside it,
    // which views do not show, so the column stays the text it is.
    if (
      unreadableRows &&
      !rows.some(
        (row) =>
          (cell(row) ?? null) !== null ||
          (type === 'date' &&
            timedRangeDays(
              row.values?.[column] ?? '',
              row.properties?.get(name)
            ))
      )
    )
      return;
    const keptName = common.name + '(文字列変換)';
    // Without a free name for the kept text, the column stays text whole,
    // rather than losing the cells the narrower type cannot hold.
    if (unreadableRows && headingsSeen.has(keptName.trim().normalize('NFC')))
      return;
    if (type === 'date' && !keepRangeEnds(name, column, common.name)) return;
    let planned: PlannedColumn;
    if (type === 'select' || type === 'multi_select') {
      const options = new Map<string, SelectOptionAttributes>();
      const colors = new Map<string, string>();
      for (const row of rows)
        for (const tag of row.properties?.get(name)?.tags ?? [])
          if (tag.color && /^[a-z]+$/.test(tag.color) && !colors.has(tag.name))
            colors.set(tag.name, tag.color === 'default' ? 'gray' : tag.color);
      let optionIndex: string | null = null;
      const add = (option: string) => {
        if (options.has(option)) return;
        optionIndex = generateFractionalIndex(optionIndex, null);
        options.set(option, {
          id: generateId(IdType.SelectOption),
          name: option,
          index: optionIndex,
          color: colors.get(option) ?? 'gray',
        });
      };
      // Notion's own order first, so the column reads as it did there, and
      // then anything the rows hold that the schema no longer lists.
      for (const option of field?.options ?? []) add(option);
      for (const row of rows) {
        const value = cell(row);
        for (const option of typeof value === 'string'
          ? [value]
          : Array.isArray(value)
            ? value
            : [])
          add(option);
      }
      planned = {
        column,
        name,
        options,
        known,
        field: {
          ...common,
          type,
          options: Object.fromEntries(
            [...options.values()].map((option) => [option.id, option])
          ),
        },
      };
    } else planned = { column, name, field: { ...common, type } };
    if (unreadableRows) {
      index = generateFractionalIndex(index, null);
      companions.push({
        column,
        name,
        keepsTextFor: type,
        known,
        field: {
          id: generateId(IdType.Field),
          name: keptName,
          index,
          type: 'text',
        },
      });
    }
    onTypedFromApi?.({ name: common.name, type, unreadableRows });
    return planned;
  };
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
    const known = candidate === 'multi_select' ? knownOptions(name) : undefined;
    // A column no cell of Notion’s own was matched to says nothing about
    // itself, and nothing is at stake in typing it here: the enrichment
    // gives an empty column its type afterwards, where a live Notion can
    // still be asked. A relation is the exception. What is at stake there
    // is not the type but the cells, which name rows: unasked, the column
    // stays the text the export wrote, and those names go into the records
    // of a database that may be read by people who cannot see what they
    // name. Whether a cell of Notion’s own was matched decides nothing
    // about that.
    const askApi = () =>
      candidate || described.get(name)?.type === 'relation'
        ? typedFromApi(name, column, common)
        : undefined;
    if (!candidate || candidate === 'text') {
      const fromApi = askApi();
      if (fromApi) return fromApi;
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
            row.properties?.get(name),
            zone,
            known
          ) === undefined
      )
    ) {
      const fromApi = askApi();
      if (fromApi) return fromApi;
      fallbackColumns.push(common.name);
      return { column, name, field: { ...common, type: 'text' } };
    }
    if (candidate === 'date' && !keepRangeEnds(name, column, common.name)) {
      fallbackColumns.push(common.name);
      return { column, name, field: { ...common, type: 'text' } };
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
        row.properties?.get(name),
        zone,
        known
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
      known,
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
  if (rollupNames)
    for (const planned of columns) {
      const isRollup =
        described.get(planned.name)?.type === 'rollup' ||
        rows.some(
          ({ properties }) => properties?.get(planned.name)?.type === 'rollup'
        );
      if (!isRollup || planned.field.type !== 'text') continue;
      planned.rollup = rollupNames;
      for (const row of rows) {
        const value = rollupText(planned, row);
        for (const withheld of readRollupCell(value, row, rollupNames).withheld)
          onRelationWithheld?.({
            row,
            name: planned.field.name,
            value,
            ...withheld,
            rollup: true,
          });
      }
    }
  // After the others, so a column's place still follows its heading's.
  // Every column carries the clock its cells were read on, so that building
  // the values later cannot pick a different one.
  return [...columns, ...rangeEnds, ...companions].map((planned) =>
    zone ? { ...planned, zone } : planned
  );
}

const rollupText = ({ column, name }: PlannedColumn, row: NotionImportRow) =>
  row.values?.[column] || row.properties?.get(name)?.text || '';

const readRollupCell = (
  value: string,
  row: NotionImportRow,
  names: RollupNames
) =>
  readRollup(
    value,
    names,
    hasRelatedRows({ path: row.path ?? '', ...row }, readRelationTargets)
  );

export function buildNotionRecordFields(
  columns: readonly PlannedColumn[],
  row: NotionImportRow
): Record<string, FieldValue> {
  const fields: Record<string, FieldValue> = {};
  for (const {
    column,
    name,
    field,
    options,
    isRangeEnd,
    keepsTextFor,
    relation,
    rollup,
    zone,
    known,
  } of columns) {
    const raw = row.values?.[column] ?? '';
    if (rollup) {
      const value = raw || row.properties?.get(name)?.text || '';
      fields[field.id] = {
        type: 'text',
        value: readRollupCell(value, row, rollup).text,
      };
      continue;
    }
    if (relation) {
      // A row this column was not made to point at is left out of the
      // record entirely, its name included. The record travels to everyone
      // the database is shared with, who may have no sight of what it
      // names; the names are reported where the import runs instead.
      if (!relation.databaseId) continue;
      const ids = readRelationTargets(raw)
        .map(({ href }) => (href ? relation.lookup(row, href) : undefined))
        .filter((target) => target?.databaseId === relation.databaseId)
        .map((target) => target!.recordId);
      if (ids.length)
        fields[field.id] = { type: 'string_array', value: [...new Set(ids)] };
      continue;
    }
    if (isRangeEnd) {
      const property = row.properties?.get(name);
      const end = (
        readDateRange(raw, property, zone) ?? timedRangeDays(raw, property)
      )?.end;
      if (end) fields[field.id] = { type: 'string', value: end };
    } else if (keepsTextFor) {
      // Only the cells the typed column beside it could not hold. A cell it
      // did hold is already there, and would read as two columns of one
      // value here.
      const source = row.properties?.get(name);
      if (readTypedValue(keepsTextFor, raw, source, zone, known) === undefined)
        fields[field.id] = { type: 'text', value: raw || source?.text || '' };
    } else if (field.type === 'text') {
      const source = row.properties?.get(name);
      fields[field.id] = { type: 'text', value: raw || source?.text || '' };
    } else if (
      field.type === 'url' ||
      field.type === 'email' ||
      field.type === 'phone'
    ) {
      const value = readTypedValue(
        field.type,
        raw,
        row.properties?.get(name),
        zone
      );
      if (typeof value === 'string')
        fields[field.id] = { type: 'string', value };
    } else if (field.type === 'select' || field.type === 'multi_select') {
      const value = readValue(
        field.type,
        raw,
        row.properties?.get(name),
        zone,
        known
      );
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
      const property = row.properties?.get(name);
      const value =
        readValue(field.type, raw, property, zone) ??
        (field.type === 'date'
          ? timedRangeDays(raw, property)?.start
          : undefined);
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
