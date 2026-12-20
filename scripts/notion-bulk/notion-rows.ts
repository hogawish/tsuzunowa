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

import { notionId, stem } from '../../packages/ui/src/lib/notion-import-html';
import { dashed, plain } from './notion-parents';
import { readNotion } from './notion-read';

const hex = /^[0-9a-f]{32}$/;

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
        })
      ),
      // True once the database was read with marks as well as values. A
      // database read before marks existed is read again rather than
      // trusted, since its rows would carry none and tell nothing apart.
      marked: z.boolean().optional(),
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
    case 'last_edited_time': {
      const at = value[value.type];
      return typeof at === 'string' && at.length >= 10
        ? 'days:' + at.slice(0, 10)
        : '';
    }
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
  token,
  fetcher = fetch,
  spacingMs = 350,
  onProgress,
  resume,
  save,
}: {
  databases: readonly string[];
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
  const ask = (url: string, body?: unknown) =>
    readNotion(
      () =>
        fetcher(url, {
          method: body ? 'POST' : 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            'notion-version': '2022-06-28',
            'content-type': 'application/json',
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        }),
      url,
      spacingMs,
      // A database with more than one data source is refused with a 400 by
      // this API version. That database simply cannot be read here, which
      // the unreadable list already says; it is no reason to throw away
      // every database read before it.
      [400, 403, 404]
    );
  let done = 0;
  for (const database of databases) {
    if (result.databases[database]?.marked) {
      onProgress?.(++done, databases.length);
      continue;
    }
    const rows: NotionRow[] = [];
    const fields: NotionDatabase['fields'] = Object.create(null);
    let readable = true;
    // The schema says what each column is, which a CSV never states. It is
    // read even when this run only compares text, because the export keeps
    // no record of it and Notion may not be reachable later.
    const described = await ask(
      `https://api.notion.com/v1/databases/${dashed(database)}`
    );
    if (described.status >= 200 && described.status < 300) {
      const body = described.body as {
        properties?: Record<string, { type?: string; [key: string]: unknown }>;
      };
      for (const [name, property] of Object.entries(body.properties ?? {})) {
        const type = property?.type;
        if (typeof type !== 'string') continue;
        const choices = (
          property[type] as { options?: { name?: string }[] } | undefined
        )?.options;
        fields[name] = {
          type,
          ...(choices && {
            options: choices.map(({ name: option }) => option ?? ''),
          }),
        };
      }
    } else readable = false;
    let cursor: string | undefined;
    const cursors = new Set<string>();
    while (readable) {
      const response = await ask(
        `https://api.notion.com/v1/databases/${dashed(database)}/query`,
        { page_size: 100, ...(cursor && { start_cursor: cursor }) }
      );
      if (response.status < 200 || response.status >= 300) {
        readable = false;
        break;
      }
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
      ) {
        readable = false;
        break;
      }
      for (const row of body.results) {
        if (typeof row.id !== 'string' || !hex.test(plain(row.id))) {
          readable = false;
          break;
        }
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
      if (!cursor) break;
      cursors.add(cursor);
    }
    if (readable) {
      result.databases[database] = {
        fields: { ...fields },
        marked: true,
        rows,
      };
      unreadable.delete(database);
    } else unreadable.add(database);
    result.missing = [...unreadable].sort();
    // Publish only complete databases. An interrupted pagination is fetched
    // again from its first page without replacing already completed results.
    result.fetchedAt = new Date().toISOString();
    if (save) await save(result);
    onProgress?.(++done, databases.length);
  }
  return result;
}

// Decide, for one database, which CSV row each Notion row is. The text both
// sides write the same way groups the candidates; a mark settles a group
// when one candidate fits it and no other does. A group a mark cannot
// settle is handed out in order, one CSV row per Notion row, so which of
// those rows a body joins follows the order of the file. They are rows the
// run has nothing left to tell apart, not rows that are alike: a column
// the harvest did not keep may still differ between them.
/**
 * How a row came by the CSV row it joined. Only 'alone' and 'mark' rest on
 * something the export says; the other two are the run doing the best it
 * can with rows it cannot tell apart, and they are reported so that the
 * bodies they placed can be found again.
 */
export type Settled =
  /** One CSV row carried this row's text, and no other did. */
  | 'alone'
  /** Several did, and the marks left exactly one of them. */
  | 'mark'
  /** Several did, and the marks ruled out every one. */
  | 'unmarked'
  /** Several did, the marks ruled out some, and order chose among the rest. */
  | 'order';

export function bindRows<Row extends { values: readonly string[] }>(
  rows: readonly NotionRow[],
  csvRows: readonly Row[],
  columns: readonly string[]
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
  // Rows that agree on every comparable column cannot be told apart by
  // anything the archive holds, so which of them a body joins is not a
  // question the export can answer. Giving each row one of its own keeps
  // every body with its database and never puts two bodies on one row,
  // which is what refusing the whole group used to cost. Columns a CSV
  // and the API write differently are not compared, so two rows paired
  // this way may still differ in a date, a person or a file.
  const csvByKey = new Map<string, Row[]>();
  for (const row of csvRows) {
    const key = csvKey(row);
    const waiting = csvByKey.get(key);
    if (waiting) waiting.push(row);
    else csvByKey.set(key, [row]);
  }
  // Where the text alone leaves several rows together, the marks are asked
  // next: the date, the relation, the people and the rest that a CSV writes
  // its own way. One row of the group that could have been written from
  // this row's marks, and no other, settles it. Anything less goes back to
  // handing out the group in order.
  const markIndex = new Map<string, number>();
  for (const [index, name] of columns.entries())
    if (counts.get(name) === 1) markIndex.set(name, index);
  const couldBe = (row: NotionRow, csv: Row) =>
    Object.entries(row.marks ?? {}).every(([name, mark]) => {
      const index = markIndex.get(name);
      return index === undefined || cellAgrees(mark, csv.values[index] ?? '');
    });
  for (const row of rows) {
    const waiting = csvByKey.get(notionKey(row));
    if (!waiting?.length) continue;
    // Narrowing three candidates to two is still better ground than taking
    // whichever came first, so the choice is made among the rows the marks
    // allow wherever they allow any at all. Where they allow none the row
    // takes what is left regardless, and says so.
    const fits = row.marks
      ? waiting.filter((csv) => couldBe(row, csv))
      : waiting;
    let at = 0;
    let how: Settled;
    if (!fits.length) how = 'unmarked';
    else {
      at = waiting.indexOf(fits[0]!);
      how =
        waiting.length === 1 ? 'alone' : fits.length === 1 ? 'mark' : 'order';
    }
    bound.set(row.id, waiting.splice(at, 1)[0]!);
    settled.set(row.id, how);
  }
  return pairing;
}
