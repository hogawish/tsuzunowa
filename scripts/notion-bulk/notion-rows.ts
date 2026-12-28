// Reading a database's rows from Notion, to settle which exported row body
// belongs to which row. A Notion HTML export gives a row body no identity,
// so an archive that lost every link, view and folder cannot say which row
// a body is. Notion itself can: each row carries its own ID.
//
// The export's CSV stays the source of a row's values. This only decides
// which CSV row a body joins, and only on properties whose text Notion
// writes the same way in both places. Dates, people and files are rendered
// for display in a CSV and in ISO in the API, so they are never compared.

import { z } from 'zod/v4';

import { dashed, plain } from './notion-parents';
import { readNotion } from './notion-read';
import { notionId, stem } from '../../packages/ui/src/lib/notion-import-html';

const hex = /^[0-9a-f]{32}$/;
// The first version that reads the tables of a database one by one.
const SOURCES_VERSION = '2025-09-03';

export const rowsFileSchema = z.strictObject({
  format: z.literal(1),
  fetchedAt: z.string(),
  // Database ID without dashes, to what Notion holds for that database.
  databases: z.record(
    z.string().regex(hex),
    z.strictObject({
      // The column as Notion types it, which a CSV cannot say. Kept even
      // where this run only compares text: a later import can build the
      // field itself from this, and Notion may be gone by then.
      fields: z.record(
        z.string(),
        z.strictObject({
          type: z.string(),
          options: z.array(z.string()).optional(),
          // How Notion calculates the column. An export only has the results.
          expression: z.string().optional(),
          rollup: z
            .strictObject({
              relation: z.string(),
              target: z.string(),
              function: z.string(),
            })
            .optional(),
          // By this a formula can name a column. Kept where there is one.
          id: z.string().optional(),
        })
      ),
      // True once the database was read with marks as well as values. A
      // database read before marks existed is read again rather than
      // trusted, since its rows would carry none and tell nothing apart.
      marked: z.boolean().optional(),
      // True where only the columns were asked for and the rows never were.
      // An empty list of rows then says nothing about how many rows Notion
      // holds, and no reader may take it for none. An entry written before
      // this existed carries no such claim, so it is read as rows, as it
      // always was, and a run resumed from one reads on unchanged.
      schemaOnly: z.boolean().optional(),
      // Set on one table of a database that has several, which is then listed
      // by the ID of the table: the database it is in, and the table's name.
      database: z.string().regex(hex).optional(),
      name: z.string().optional(),
      rows: z.array(
        z.strictObject({
          id: z.string().regex(hex),
          title: z.string(),
          // Property name to its text, for the comparable columns only.
          values: z.record(z.string(), z.string()),
          // Property name to a mark for a column a CSV writes its own way.
          // Not text to compare: a claim the CSV cell has to be consistent
          // with. See distinguishing and cellAgrees.
          marks: z.record(z.string(), z.string()).optional(),
        })
      ),
    })
  ),
  // Databases the integration could not read.
  missing: z.array(z.string().regex(hex)),
});

export type RowsFile = z.infer<typeof rowsFileSchema>;
export type NotionDatabase = RowsFile['databases'][string];
export type NotionRow = NotionDatabase['rows'][number];

export const archiveDatabaseId = (path: string) =>
  notionId(stem(path).replace(/_all$/i, ''));

const text = (parts: unknown): string =>
  Array.isArray(parts)
    ? parts
        .map((part) =>
          typeof (part as { plain_text?: unknown })?.plain_text === 'string'
            ? (part as { plain_text: string }).plain_text
            : ''
        )
        .join('')
    : '';

// Only what a CSV and the API spell the same way. A property left out here
// is not compared, so a row the archive cannot tell apart stays unpaired
// instead of joining the wrong one.
// The column types whose text a CSV and the API spell the same way.
export const COMPARABLE_TYPES = new Set([
  'title',
  'rich_text',
  'select',
  'status',
  'multi_select',
  'number',
  'url',
  'email',
  'phone_number',
]);

export function comparable(property: unknown): string | undefined {
  const value = property as { type?: string; [key: string]: unknown };
  switch (value?.type) {
    case 'title':
      return text(value.title);
    case 'rich_text':
      return text(value.rich_text);
    case 'select':
      return (value.select as { name?: string } | null)?.name ?? '';
    case 'status':
      return (value.status as { name?: string } | null)?.name ?? '';
    case 'multi_select':
      return ((value.multi_select ?? []) as { name?: string }[])
        .map(({ name }) => name ?? '')
        .join(', ');
    case 'number':
      return value.number === null || value.number === undefined
        ? ''
        : String(value.number);
    case 'url':
    case 'email':
    case 'phone_number':
      return (value[value.type] as string | null) ?? '';
    default:
      // date, people, files, relation, rollup, formula, checkbox and the
      // rest: written for display in a CSV, or needing another lookup.
      return undefined;
  }
}

// A CSV writes a date, a person, a relation or a file for a reader, in a
// format the column's own settings decide, and the API writes it for a
// program. Reproducing the CSV's wording would mean re-implementing every
// one of those settings, and getting one wrong would pair rows that do not
// belong together. So nothing is reproduced: the API value becomes a mark,
// a short claim about the row, and a CSV cell is only ever asked whether it
// could have been written from that claim. Formulas, rollups and buttons
// get no mark, because what a CSV shows for them is a computed display with
// nothing in the API to check it against.
export function distinguishing(property: unknown): string | undefined {
  const value = property as { type?: string; [key: string]: unknown };
  const names = (people: unknown) =>
    ((people ?? []) as { name?: string }[])
      .map(({ name }) => (name ?? '').trim())
      .filter(Boolean);
  switch (value?.type) {
    case 'relation': {
      const ids = ((value.relation ?? []) as { id?: string }[])
        .map(({ id }) => plain(id ?? ''))
        .filter((id) => hex.test(id));
      return ids.length ? 'ids:' + [...new Set(ids)].sort().join(',') : '';
    }
    case 'date': {
      const range = value.date as { start?: string; end?: string } | null;
      const days = [range?.start, range?.end]
        .filter((at): at is string => typeof at === 'string')
        .map((at) => at.slice(0, 10))
        .filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day));
      return days.length ? 'days:' + [...new Set(days)].join(',') : '';
    }
    case 'created_time':
    case 'last_edited_time':
      return undefined;
    case 'people':
      return 'names:' + names(value.people).sort().join('|');
    case 'created_by':
    case 'last_edited_by': {
      const who = (value[value.type] as { name?: string } | null)?.name;
      return 'names:' + (who ?? '').trim();
    }
    case 'files':
      return (
        'names:' +
        ((value.files ?? []) as { name?: string }[])
          .map(({ name }) => (name ?? '').trim())
          .filter(Boolean)
          .sort()
          .join('|')
      );
    case 'checkbox':
      return 'checked:' + (value.checkbox === true ? 'y' : 'n');
    case 'unique_id': {
      const number = (value.unique_id as { number?: number } | null)?.number;
      return typeof number === 'number' ? 'number:' + number : '';
    }
    default:
      return undefined;
  }
}

// An ID on its own, not a run of hex that happens to be long enough. A
// link is escaped, and an escape such as %20 ends in hex of its own, so
// the escapes come off first and the ID has to end where it ends.
const CSV_ID = /(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/g;
const unescaped = (text: string) =>
  text.replace(/%([0-9a-f]{2})/gi, (whole, pair: string) => {
    const code = Number.parseInt(pair, 16);
    // Only the ASCII escapes matter here; a multi-byte one is left alone
    // rather than half-decoded into a character the archive never wrote.
    return code < 0x80 ? String.fromCharCode(code) : whole;
  });
const MONTHS = [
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
 * Whether a CSV cell could have been written from this mark. An empty mark
 * asks only that the cell be empty too; anything the mark names has to be
 * present, in whatever words the export chose.
 */
export function cellAgrees(mark: string, cell: string): boolean {
  const separator = mark.indexOf(':');
  const kind = mark.slice(0, separator);
  const body = mark.slice(separator + 1);
  const text = cell.trim();
  if (!body) return !text;
  if (!text) return false;
  switch (kind) {
    case 'ids': {
      // A CSV writes a relation as a title and a link into the export, and
      // the link holds the page's own ID, so the titles never have to be
      // looked up. The link is a path, so it names the folders above the
      // page as well: the IDs it carries are asked to include the ones the
      // mark names, not to be only those.
      const found = new Set(unescaped(text).toLowerCase().match(CSV_ID) ?? []);
      return body.split(',').every((id) => found.has(id));
    }
    case 'days': {
      // Day, month and year, in any order and any wording: a CSV may put
      // the month in words, write the year first or last, and add a zone.
      const lower = text.toLowerCase();
      const numbers = new Set(
        (lower.match(/\d+/g) ?? []).map((part) => Number(part))
      );
      const month = MONTHS.findIndex((name) => lower.includes(name)) + 1;
      if (month) numbers.add(month);
      return body.split(',').every((day) => {
        const [year, mm, dd] = day.split('-').map(Number);
        return numbers.has(year!) && numbers.has(mm!) && numbers.has(dd!);
      });
    }
    case 'names':
      return body.split('|').every((name) => text.includes(name));
    case 'checked':
      // Notion writes a tick as Yes or No in a CSV, and nothing else does.
      return body === 'y'
        ? /^(yes|true)$/i.test(text)
        : /^(no|false)$/i.test(text);
    case 'number':
      return (text.match(/\d+/g) ?? []).includes(body);
    default:
      return false;
  }
}

export type RowFetcher = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    redirect: 'error';
    signal: AbortSignal;
  }
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export async function harvestRows({
  databases,
  schemas = [],
  token,
  fetcher = fetch,
  spacingMs = 350,
  onProgress,
  resume,
  save,
}: {
  databases: readonly string[];
  /** Databases to read the schema of, without reading their rows. */
  schemas?: readonly string[];
  token: string;
  fetcher?: RowFetcher;
  spacingMs?: number;
  onProgress?: (done: number, total: number) => void;
  resume?: RowsFile;
  save?: (file: RowsFile) => Promise<void>;
}): Promise<RowsFile> {
  // Every database already read is kept, not just the ones this run asks
  // about. Each run asks about a different set, and dropping the rest would
  // throw away the reading the earlier runs paid for.
  const result: RowsFile = {
    format: 1,
    fetchedAt: new Date().toISOString(),
    databases: { ...(resume?.databases ?? {}) },
    missing: [...(resume?.missing ?? [])].sort(),
  };
  const unreadable = new Set(result.missing);
  const ask = (url: string, body?: unknown, version = '2022-06-28') =>
    readNotion(
      () =>
        fetcher(url, {
          method: body ? 'POST' : 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            'notion-version': version,
            'content-type': 'application/json',
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        }),
      url,
      spacingMs,
      // A database with more than one data source is refused with a 400 by
      // the older API version, and is then asked for source by source. One
      // that cannot be read either way goes on the unreadable list; it is no
      // reason to throw away every database read before it.
      [400, 403, 404]
    );
  // The schema says what each column is, which a CSV never states. It is
  // read even when this run only compares text, because the export keeps
  // no record of it and Notion may not be reachable later. One call, and
  // no page of rows, so a database whose rows nobody needs costs only this.
  const describe = async (path: string, version?: string) => {
    const fields: NotionDatabase['fields'] = Object.create(null);
    const described = await ask(
      `https://api.notion.com/v1/${path}`,
      undefined,
      version
    );
    const { status } = described;
    if (status < 200 || status >= 300) return { status, fields: null };
    const body = described.body as {
      properties?: Record<string, { type?: string; [key: string]: unknown }>;
    };
    const hasFormula = Object.values(body.properties ?? {}).some(
      (property) => property?.type === 'formula'
    );
    for (const [name, property] of Object.entries(body.properties ?? {})) {
      const type = property?.type;
      if (typeof type !== 'string') continue;
      const settings = property[type] as Record<string, unknown> | undefined;
      const choices = (
        property[type] as { options?: { name?: string }[] } | undefined
      )?.options;
      fields[name] = {
        type,
        ...(choices && {
          options: choices.map(({ name: option }) => option ?? ''),
        }),
        ...(type === 'formula' && {
          expression: String(settings?.expression ?? ''),
        }),
        ...(type === 'rollup' && {
          rollup: {
            relation: String(settings?.relation_property_name ?? ''),
            target: String(settings?.rollup_property_name ?? ''),
            function: String(settings?.function ?? ''),
          },
        }),
        ...(hasFormula &&
          typeof property.id === 'string' && { id: property.id }),
      };
    }
    return { status, fields };
  };
  // Every row, or nothing where one page of them could not be read.
  const readRows = async (path: string, version?: string) => {
    const rows: NotionRow[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (;;) {
      const response = await ask(
        `https://api.notion.com/v1/${path}/query`,
        { page_size: 100, ...(cursor && { start_cursor: cursor }) },
        version
      );
      if (response.status < 200 || response.status >= 300) return null;
      const body = response.body as {
        results?: { id?: string; properties?: Record<string, unknown> }[];
        next_cursor?: string | null;
        has_more?: boolean;
        request_status?: { incomplete_reason?: string };
      };
      if (
        !Array.isArray(body.results) ||
        typeof body.has_more !== 'boolean' ||
        body.request_status?.incomplete_reason ||
        (body.has_more && (!body.next_cursor || cursors.has(body.next_cursor)))
      )
        return null;
      for (const row of body.results) {
        if (typeof row.id !== 'string' || !hex.test(plain(row.id))) return null;
        const values: Record<string, string> = Object.create(null);
        const marks: Record<string, string> = Object.create(null);
        let title = '';
        for (const [name, property] of Object.entries(row.properties ?? {})) {
          const rendered = comparable(property);
          if (rendered === undefined) {
            const mark = distinguishing(property);
            if (mark !== undefined) marks[name] = mark;
            continue;
          }
          values[name] = rendered;
          if ((property as { type?: string }).type === 'title')
            title = rendered;
        }
        rows.push({
          id: plain(row.id),
          title,
          values: { ...values },
          marks: { ...marks },
        });
      }
      cursor = body.has_more ? (body.next_cursor ?? undefined) : undefined;
      if (!cursor) return rows;
      cursors.add(cursor);
    }
  };
  // A database with several tables answers only the version that knows them,
  // which reads each table by an ID of its own.
  const readSources = async (database: string) => {
    const answer = await ask(
      `https://api.notion.com/v1/databases/${dashed(database)}`,
      undefined,
      SOURCES_VERSION
    );
    const { data_sources: sources } = (answer.body ?? {}) as {
      data_sources?: { id?: string; name?: string }[];
    };
    if (answer.status !== 200 || !Array.isArray(sources) || !sources.length)
      return null;
    const read = new Map<string, NotionDatabase>();
    for (const { id, name } of sources) {
      if (typeof id !== 'string' || !hex.test(plain(id))) return null;
      const path = `data_sources/${dashed(plain(id))}`;
      const { fields } = await describe(path, SOURCES_VERSION);
      const rows = fields && (await readRows(path, SOURCES_VERSION));
      if (!rows) return null;
      read.set(plain(id), {
        fields: { ...fields },
        marked: true,
        database,
        ...(name && { name }),
        rows,
      });
    }
    return read;
  };
  let done = 0;
  for (const database of databases) {
    if (
      result.databases[database]?.marked ||
      (!unreadable.has(database) &&
        Object.values(result.databases).some(
          (source) => source.database === database
        ))
    ) {
      onProgress?.(++done, databases.length);
      continue;
    }
    const path = `databases/${dashed(database)}`;
    const { status, fields } = await describe(path);
    const rows = fields && (await readRows(path));
    const read = rows
      ? new Map([[database, { fields: { ...fields }, marked: true, rows }]])
      : status === 400
        ? await readSources(database)
        : null;
    if (read) {
      for (const [id, source] of read) {
        result.databases[id] = source;
        unreadable.delete(id);
      }
      unreadable.delete(database);
    } else unreadable.add(database);
    result.missing = [...unreadable].sort();
    // Publish only complete databases. An interrupted pagination is fetched
    // again from its first page without replacing already completed results.
    result.fetchedAt = new Date().toISOString();
    if (save) await save(result);
    onProgress?.(++done, databases.length);
  }
  // Databases whose columns the import wants to build but whose rows it can
  // join without asking. Already answered ones are left alone, whether the
  // answer was their rows or their schema by itself.
  for (const database of schemas) {
    if (result.databases[database] || unreadable.has(database)) continue;
    const { fields } = await describe(`databases/${dashed(database)}`);
    if (!fields) {
      unreadable.add(database);
      result.missing = [...unreadable].sort();
    } else result.databases[database] = { fields, rows: [], schemaOnly: true };
    result.fetchedAt = new Date().toISOString();
    if (save) await save(result);
  }
  // Read before formulas and rollups were kept. Their rows stay as they are.
  const asked = new Set([...databases, ...schemas]);
  for (const [id, source] of Object.entries(result.databases)) {
    if (
      !asked.has(source.database ?? id) ||
      Object.values(source.fields).every(
        ({ type, expression, rollup }) =>
          (type !== 'formula' || expression !== undefined) &&
          (type !== 'rollup' || rollup !== undefined)
      )
    )
      continue;
    const { fields } = await (source.database
      ? describe(`data_sources/${dashed(id)}`, SOURCES_VERSION)
      : describe(`databases/${dashed(id)}`));
    if (!fields) continue;
    result.databases[id] = { ...source, fields: { ...fields } };
    if (save) await save(result);
  }
  return result;
}

// Decide, for one database, which CSV row each Notion row is. The text both
// sides write the same way groups the candidates; a mark settles a group
// when one candidate fits it and no other row claims that candidate. Give
// each compatible body a distinct row where possible, recording assignments
// that are not independently unique. Never assign a contradicted candidate.
/**
 * How a row came by the CSV row it joined. Only 'alone' and 'mark' rest on
 * something the export says; 'order' is a compatible assignment that is
 * not independently unique, reported so its body can be found again.
 */
export type Settled =
  /** One CSV row carried this row's text, and no other did. */
  | 'alone'
  /** Several did, and the marks left exactly one of them. */
  | 'mark'
  /** The remaining compatible assignments were not independently unique. */
  | 'order';

export function bindRows<Row extends { values: readonly string[] }>(
  rows: readonly NotionRow[],
  csvRows: readonly Row[],
  columns: readonly string[],
  ignoredMarkColumns: ReadonlySet<string> = new Set()
) {
  const bound = new Map<string, Row>();
  const settled = new Map<string, Settled>();
  const pairing = { bound, settled };
  if (!rows.length || new Set(rows.map(({ id }) => id)).size !== rows.length)
    return pairing;

  const counts = new Map<string, number>();
  for (const name of columns) counts.set(name, (counts.get(name) ?? 0) + 1);
  const shared = columns
    .map((name, index) => ({ name, index }))
    .filter(
      ({ name }) =>
        counts.get(name) === 1 &&
        rows.every(({ values }) => Object.hasOwn(values, name))
    );
  if (!shared.length) return pairing;

  const notionKey = (row: NotionRow) =>
    JSON.stringify(shared.map(({ name }) => row.values[name]));
  const csvKey = (row: Row) =>
    JSON.stringify(shared.map(({ index }) => row.values[index] ?? null));
  const csvByKey = new Map<string, Row[]>();
  for (const row of csvRows) {
    const key = csvKey(row);
    const waiting = csvByKey.get(key);
    if (waiting) waiting.push(row);
    else csvByKey.set(key, [row]);
  }
  // Narrow each group using additional evidence before assigning any row.
  const markIndex = new Map<string, number>();
  for (const [index, name] of columns.entries())
    if (counts.get(name) === 1) markIndex.set(name, index);
  const couldBe = (row: NotionRow, csv: Row) =>
    Object.entries(row.marks ?? {}).every(([name, mark]) => {
      const index = markIndex.get(name);
      return (
        index === undefined ||
        ignoredMarkColumns.has(name) ||
        (csv.values[index] !== undefined &&
          cellAgrees(mark, csv.values[index]!))
      );
    });
  const byKey = new Map<string, NotionRow[]>();
  for (const row of rows) {
    const key = notionKey(row);
    const group = byKey.get(key);
    if (group) group.push(row);
    else byKey.set(key, [row]);
  }
  for (const [key, group] of byKey) {
    const candidates = csvByKey.get(key);
    if (!candidates?.length) continue;
    const first = candidates[0]!;
    const equivalent = candidates.every(
      (csv) =>
        csv.values.length === first.values.length &&
        csv.values.every((value, index) => value === first.values[index])
    );
    // Very large groups of identical exported values need no dense graph.
    if (equivalent) {
      const eligible = group.filter((row) => couldBe(row, first));
      for (
        let index = 0;
        index < Math.min(eligible.length, candidates.length);
        index++
      ) {
        const row = eligible[index]!;
        bound.set(row.id, candidates[index]!);
        settled.set(
          row.id,
          candidates.length === 1 && group.length === 1 ? 'alone' : 'order'
        );
      }
      continue;
    }
    const fits = new Map(
      group.map((row) => [row, candidates.filter((csv) => couldBe(row, csv))])
    );
    const claims = new Map<Row, number>();
    for (const choices of fits.values())
      for (const csv of choices) claims.set(csv, (claims.get(csv) ?? 0) + 1);
    const assigned = new Map<Row, NotionRow>();
    // Prefer a row with fewer compatible choices. If necessary, move an
    // earlier ambiguous match to another compatible row, never to a row
    // contradicted by its own marks. Unique matches cannot be displaced.
    const ordered = [...group].sort(
      (left, right) => fits.get(left)!.length - fits.get(right)!.length
    );
    for (const row of ordered) {
      const pending = [row];
      const via = new Map<NotionRow, Row>();
      const from = new Map<Row, NotionRow>();
      let free: Row | undefined;
      for (let i = 0; i < pending.length && !free; i++) {
        const claimant = pending[i]!;
        for (const candidate of fits.get(claimant)!) {
          if (from.has(candidate)) continue;
          from.set(candidate, claimant);
          const owner = assigned.get(candidate);
          if (!owner) {
            free = candidate;
            break;
          }
          if (!via.has(owner) && owner !== row) {
            via.set(owner, candidate);
            pending.push(owner);
          }
        }
      }
      while (free) {
        const claimant = from.get(free)!;
        assigned.set(free, claimant);
        free = via.get(claimant);
      }
    }
    for (const [csv, row] of assigned) {
      bound.set(row.id, csv);
      settled.set(
        row.id,
        fits.get(row)!.length === 1 && claims.get(csv) === 1
          ? candidates.length === 1 && group.length === 1
            ? 'alone'
            : 'mark'
          : 'order'
      );
    }
  }
  return pairing;
}
