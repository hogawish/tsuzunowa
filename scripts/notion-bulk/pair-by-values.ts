import type { NotionParent } from './plan';
import type { rowFolderOwners } from './row-folders';
import {
  notionId,
  stem,
  type NotionRowProperty,
} from '../../packages/ui/src/lib/notion-import-html';
import type {
  CollectionRow,
  CsvTable,
} from '../../packages/ui/src/lib/notion-import-rows';

type RowPage = {
  path: string;
  kind: 'page' | 'database' | 'record';
  name: string;
  row?: boolean;
  titleLink?: string;
  properties?: ReadonlyMap<string, NotionRowProperty | null>;
};

const plain = (text?: string) =>
  (text ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
const title = (text?: string) => plain(text) || 'Untitled';
const bare = (text: string) => text.replace(/\s+/g, '');
/** A CSV writes a link in a text as the text and the address in brackets. */
const LINK = /\s*\((?:https?:\/\/|[^()]*\.html?)[^()]*\)/gi;

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');

/** The days and times a text names, or nothing where one cannot be read. */
export function namedTimes(text: string) {
  const parts = plain(text)
    .replace(/\s*\([^()]*\)/g, '')
    .split(/\s*→\s*/);
  const times = parts.map((part) => {
    const day =
      part.match(/^@?(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T]+(.*))?$/) ??
      undefined;
    const named = part.match(
      /^@?([a-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})(?: (.*))?$/i
    );
    const month = named ? MONTHS.indexOf(named[1]!.toLowerCase()) + 1 : 0;
    const date = day
      ? [Number(day[1]), Number(day[2]), Number(day[3])]
      : named && month
        ? [Number(named[3]), month, Number(named[2])]
        : undefined;
    if (!date) return;
    const rest = (day ? day[4] : named![4])?.trim();
    if (!rest) return { date: date.join('-') };
    const time = rest.match(/^(\d{1,2}):(\d{2})(?: ?([ap])m)?$/i);
    if (!time) return;
    const half = time[3]?.toLowerCase();
    const hour = half
      ? (Number(time[1]) % 12) + (half === 'p' ? 12 : 0)
      : Number(time[1]);
    return { date: date.join('-'), time: hour + ':' + time[2] };
  });
  return times.every((time) => time !== undefined) ? times : undefined;
}

/**
 * Whether a CSV cell holds what the page shows. Nothing is returned where the
 * two are written too differently to tell, which counts for neither side.
 */
export function sameValue(
  property: NotionRowProperty,
  cell: string
): boolean | undefined {
  const text = plain(property.text);
  const csv = plain(cell);
  switch (property.type) {
    case 'checkbox':
      return property.checked === undefined || !/^(yes|no)$/i.test(csv)
        ? undefined
        : property.checked === /^yes$/i.test(csv);
    case 'select':
    case 'status':
    case 'multi_select':
      return (
        (property.tags.length
          ? plain(property.tags.map(({ name }) => name).join(', '))
          : text) === csv
      );
    case 'date':
    case 'created_time':
    case 'last_edited_time': {
      if (text === csv) return true;
      if (!text || !csv) return false;
      const shown = namedTimes(text);
      const held = namedTimes(csv);
      if (!shown || !held) return;
      if (shown.length !== held.length) return false;
      return shown.every(
        (one, index) =>
          one.date === held[index]!.date &&
          (!one.time || !held[index]!.time || one.time === held[index]!.time)
      );
    }
    case 'text':
    case 'url':
    case 'email':
    case 'phone_number':
      // A line break is not in the text of the page.
      if (
        bare(text) === bare(csv) ||
        bare(text) === bare(csv.replace(LINK, ''))
      )
        return true;
      return /https?:|\.\.\/|\.html?\)|@/i.test(csv) ? undefined : false;
    case 'number':
      return text === csv;
    case 'auto_increment_id':
    case 'unique_id':
      // The CSV leaves the prefix out.
      return (
        text.replace(/^.*-(?=\d+$)/, '') === csv.replace(/^.*-(?=\d+$)/, '')
      );
    default:
      // People, files, relations and computed columns are worded for display.
      return;
  }
}

/**
 * The CSV row of each row page, where the title and the values both sides show
 * leave only one. The page must fit no other row, and the row no other page,
 * whether or not that one has been placed already. A title alone is not
 * enough: at least one value has to agree.
 */
export function pairRowsByValues<T extends RowPage>(
  tables: readonly CsvTable<T>[],
  pages: Iterable<T>,
  owners: ReturnType<typeof rowFolderOwners<T>>,
  notionParents?: ReadonlyMap<string, NotionParent>
) {
  type Claim = { row: CollectionRow; table: CsvTable<T> };
  type Fit = Claim & { agreed: number; shown: number };
  const indexes = new Map<
    CsvTable<T>,
    { columns: Map<string, number>; rows: Map<string, CollectionRow[]> }
  >();
  const indexOf = (table: CsvTable<T>) => {
    let index = indexes.get(table);
    if (index) return index;
    index = { columns: new Map(), rows: new Map() };
    for (const [at, name] of (table.rows[0]?.values ?? []).entries()) {
      const key = plain(name);
      // Which of two columns of one name a page means is not known.
      index.columns.set(key, index.columns.has(key) ? -1 : at);
    }
    for (const row of table.rows.slice(1)) {
      const name = row.values[0] ?? '';
      for (const key of new Set([title(name), title(name.replace(LINK, ''))])) {
        const list = index.rows.get(key);
        if (list) list.push(row);
        else index.rows.set(key, [row]);
      }
    }
    indexes.set(table, index);
    return index;
  };
  const fits = new Map<T, Fit[]>();
  const claims = new Map<CollectionRow, number>();
  // A page that shows only empty values fits any row of its title, so it is
  // no rival to a page whose values do fit.
  const proven = new Map<CollectionRow, number>();
  for (const page of pages) {
    if (page.kind !== 'page' || !page.row) continue;
    const parent = notionParents?.get(notionId(stem(page.path)) ?? '');
    let places: Iterable<CsvTable<T>> = owners.byFolder(page);
    if (parent) {
      if (parent.kind !== 'database' || !parent.parent) continue;
      const known = owners.byId(parent.parent);
      const both = [...places].filter((table) => known.has(table));
      places = both.length || [...places].length ? both : known;
    }
    const found: Fit[] = [];
    for (const table of places) {
      const { columns, rows } = indexOf(table);
      const named = new Set([
        ...(rows.get(title(page.name)) ?? []),
        ...((page.titleLink && rows.get(plain(page.titleLink))) || []),
      ]);
      for (const row of named) {
        let agreed = 0;
        let shown = 0;
        let refused = false;
        for (const [name, property] of page.properties ?? []) {
          const at = columns.get(plain(name)) ?? -1;
          const cell = row.values[at];
          if (at < 1 || !property || cell === undefined) continue;
          const same = sameValue(property, cell);
          if (same) {
            agreed++;
            if (plain(cell)) shown++;
          } else if (same === false) {
            refused = true;
            break;
          }
        }
        if (!refused) found.push({ row, table, agreed, shown });
      }
    }
    for (const { row, shown } of found) {
      claims.set(row, (claims.get(row) ?? 0) + 1);
      if (shown) proven.set(row, (proven.get(row) ?? 0) + 1);
    }
    fits.set(page, found);
  }
  const paired = new Map<T, Claim>();
  for (const [page, found] of fits) {
    const only = found.length === 1 ? found[0]! : undefined;
    if (only?.agreed && (only.shown ? proven : claims).get(only.row) === 1)
      paired.set(page, { row: only.row, table: only.table });
  }
  return paired;
}
