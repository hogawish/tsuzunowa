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
      rows: z.array(
        z.strictObject({
          id: z.string().regex(hex),
          title: z.string(),
          // Property name to its text, for the comparable columns only.
          values: z.record(z.string(), z.string()),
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
    if (result.databases[database]) {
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
        let title = '';
        for (const [name, property] of Object.entries(row.properties ?? {})) {
          const rendered = comparable(property);
          if (rendered === undefined) continue;
          values[name] = rendered;
          if ((property as { type?: string }).type === 'title')
            title = rendered;
        }
        rows.push({ id: plain(row.id), title, values: { ...values } });
      }
      cursor = body.has_more ? (body.next_cursor ?? undefined) : undefined;
      if (!cursor) break;
      cursors.add(cursor);
    }
    if (readable) {
      result.databases[database] = { fields: { ...fields }, rows };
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

// Decide, for one database, which CSV row each Notion row is. A row is only
// bound when the comparable columns single it out in both directions: one
// CSV row fits this Notion row, and no other Notion row fits that CSV row.
export function bindRows<Row extends { values: readonly string[] }>(
  rows: readonly NotionRow[],
  csvRows: readonly Row[],
  columns: readonly string[]
) {
  const bound = new Map<string, Row>();
  if (!rows.length || new Set(rows.map(({ id }) => id)).size !== rows.length)
    return bound;

  const counts = new Map<string, number>();
  for (const name of columns) counts.set(name, (counts.get(name) ?? 0) + 1);
  const shared = columns
    .map((name, index) => ({ name, index }))
    .filter(
      ({ name }) =>
        counts.get(name) === 1 &&
        rows.every(({ values }) => Object.hasOwn(values, name))
    );
  if (!shared.length) return bound;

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
  for (const row of rows) {
    const waiting = csvByKey.get(notionKey(row));
    const csv = waiting?.shift();
    if (csv) bound.set(row.id, csv);
  }
  return bound;
}
