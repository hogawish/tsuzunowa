import type { RowsFile } from './notion-rows';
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
  let first: string | undefined;
  const times = parts.map((written) => {
    // A range within one day names the day once.
    const part =
      first && /^\d{1,2}:\d{2}(?: ?[ap]m)?$/i.test(written)
        ? first + ' ' + written
        : written;
    first ??= written.replace(/ \d{1,2}:\d{2}(?: ?[ap]m)?$/i, '');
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
      return /https?:|\.\.\/|\.(?:html?|csv)(?:\)|$)|@/i.test(csv)
        ? undefined
        : false;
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

/** Whether only one of two dates that agree has a time of day. */
function timeOnOneSide(property: NotionRowProperty, cell: string) {
  if (!/^(?:date|created_time|last_edited_time)$/.test(property.type)) return;
  const shown = namedTimes(property.text);
  const held = namedTimes(cell);
  return shown?.some(({ time }, index) => !time !== !held?.[index]?.time);
}

/** A CSV writes a mention of a page as "Untitled" and the page it names. */
const MENTION = /Untitled \(((?:[^()]|\([^()]*\))*\.html?)\)/g;
const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const linkedId = (href: string) => notionId(stem(decoded(href)));

/** The titles a page may carry for a row whose title the CSV writes so. */
function rowTitles(cell: string) {
  const mentioned = cell.replace(MENTION, (whole, href: string) => {
    const name = decoded(href).split('/').at(-1)!;
    return linkedId(href)
      ? '@' + name.replace(/ [a-f\d]{32}\.html?$/i, '')
      : whole;
  });
  const alone = cell.trim().match(/^[^()]*\((.*\.html?)\)$/)?.[1];
  const id = alone && linkedId(alone);
  return new Set([
    title(cell),
    ...(mentioned === cell ? [title(cell.replace(LINK, ''))] : []),
    title(mentioned),
    ...(id ? ['\0' + id] : []),
  ]);
}

/** What a CSV writes in place of a link, whose text in the page is not known. */
const REWORDED =
  /Untitled \((?:[^()]|\([^()]*\))*\)|\((?:https?:\/\/|[^()]*\.html?)[^()]*\)|https?:\/\/[\x21-\x7e]*|\S*%[a-f\d]{2}\S*\.(?:html?|csv)\S*/gi;

/**
 * Whether a CSV may have written the title of a page so. It makes an address
 * of a text that looks like one, writes a link as its address, and leaves a
 * mention of a person out. Everything else in the two has to be the same.
 */
export function mayBeReworded(cell: string, name: string) {
  const marked = plain(cell).replace(REWORDED, '\0');
  const linked = marked.includes('\0');
  // Without any text nothing tells a mention left out from another title.
  if (!linked && (!marked || !name.includes('@'))) return false;
  const mention = '(?:@.*)?';
  const pattern = marked
    .split(/(\0| )/)
    .map((part) =>
      part === '\0'
        ? '.*'
        : part === ' '
          ? mention
          : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    )
    .join('');
  return new RegExp(`^${mention}${pattern}${mention}$`, 'u').test(
    bare(plain(name))
  );
}

/** Why a page that lists the values of a row was joined to none. */
export type LooseRowReason =
  /** Notion does not list it among the rows, and every row has its page. */
  | 'template'
  /** One of the two is so, and the other is not known or not so. */
  | 'likely-template'
  | 'no-values'
  /** Rows with different values fit it. */
  | 'several-rows'
  /** More pages fit a row than there are rows like it. */
  | 'several-pages'
  /** No row holds its title and values. */
  | 'no-row'
  /** The export has no table for it. */
  | 'no-table';

/** What a CSV would say, from the values the page itself lists. */
export function rowFromPage(
  page: Pick<RowPage, 'name' | 'properties'>,
  columns: readonly string[]
): CollectionRow {
  const named = new Map(
    [...(page.properties ?? [])].map(([name, value]) => [plain(name), value])
  );
  return {
    values: columns.map((column, index) => {
      if (!index) return page.name === 'Untitled' ? '' : page.name;
      const property = named.get(plain(column));
      if (!property) return '';
      if (property.type === 'checkbox') return property.checked ? 'Yes' : 'No';
      return property.tags.length
        ? property.tags.map(({ name }) => name).join(', ')
        : property.text;
    }),
  };
}

/**
 * Whether a page may be that of a row, going by its values alone. The title is
 * no reason against it, because a CSV writes the links and mentions in one in
 * its own way. Some value has to speak for it all the same: a box that is not
 * ticked is what every new row has, so it does not.
 */
export function mayBeRow(
  page: Pick<RowPage, 'name' | 'properties'>,
  headings: readonly string[],
  values: readonly string[]
) {
  let agreed = title(page.name) === title(values[0]);
  for (const [name, property] of page.properties ?? []) {
    const at = headings.findIndex((heading) => plain(heading) === plain(name));
    if (at < 1 || !property) continue;
    const cell = values[at] ?? '';
    const same = sameValue(property, cell);
    if (same === false) return false;
    if (
      same &&
      plain(cell) &&
      (property.type !== 'checkbox' || property.checked)
    )
      agreed = true;
  }
  return agreed;
}

/**
 * The CSV row of each row page, where the title and the values both sides show
 * leave only one. Rows that hold the very same values count as one, because
 * it makes no difference which of them a page is joined to. What is settled
 * leaves fewer rows for the pages that are left. A page lists every value its
 * row has, so a value it does not list speaks against the row. A title alone
 * is not enough: a value has to agree, or the row must hold no other. Where a
 * CSV may have worded the title another way, two values have to agree.
 */
export function pairRowsByValues<T extends RowPage>(
  tables: readonly CsvTable<T>[],
  pages: Iterable<T>,
  owners: ReturnType<typeof rowFolderOwners<T>>,
  notionParents?: ReadonlyMap<string, NotionParent>,
  notionRows?: RowsFile
) {
  type Claim = {
    row: CollectionRow;
    table: CsvTable<T>;
    equals?: readonly CollectionRow[];
  };
  /** Rows of one table that hold the same values. */
  type Kind = {
    table: CsvTable<T>;
    rows: CollectionRow[];
    free: number;
  };
  /** `weak` is set where a row that reads the same in full is better. */
  type Fit = {
    agreed: number;
    shown: number;
    unlisted: boolean;
    weak: boolean;
  };
  type Waiting = { page: T; known: boolean; fits: Map<Kind, Fit> };
  const indexes = new Map<
    CsvTable<T>,
    { columns: Map<string, number>; kinds: Kind[]; named: Map<string, Kind[]> }
  >();
  const indexOf = (table: CsvTable<T>) => {
    let index = indexes.get(table);
    if (index) return index;
    index = { columns: new Map(), kinds: [], named: new Map() };
    for (const [at, name] of (table.rows[0]?.values ?? []).entries()) {
      const key = plain(name);
      // Which of two columns of one name a page means is not known.
      index.columns.set(key, index.columns.has(key) ? -1 : at);
    }
    const same = new Map<string, Kind>();
    for (const row of table.rows.slice(1)) {
      const key = JSON.stringify(row.values);
      const known = same.get(key);
      if (known) {
        known.rows.push(row);
        known.free++;
        continue;
      }
      const kind = { table, rows: [row], free: 1 };
      same.set(key, kind);
      index.kinds.push(kind);
      for (const name of rowTitles(row.values[0] ?? '')) {
        const list = index.named.get(name);
        if (list) list.push(kind);
        else index.named.set(name, [kind]);
      }
    }
    indexes.set(table, index);
    return index;
  };

  const paired = new Map<T, Claim>();
  /** Pages left without a row, with their database where only one can be. */
  const loose = new Map<T, { reason: LooseRowReason; table?: CsvTable<T> }>();
  /** Rows Notion lists and the CSV left out, made from their pages. */
  const added = new Map<T, Claim>();
  const placesOf = new Map<T, CsvTable<T>[]>();
  const leave = (page: T, reason: LooseRowReason) => {
    const places = placesOf.get(page) ?? [];
    const databases = new Set(places.map(({ database }) => database));
    loose.set(page, {
      reason,
      ...(databases.size === 1 && { table: places[0] }),
    });
  };
  const listed = new Map<string, Set<string>>();
  const rowIds = (database: string) => {
    const source = notionRows?.databases[database];
    if (!source || source.schemaOnly) return;
    let ids = listed.get(database);
    if (!ids) {
      ids = new Set(source.rows.map(({ id }) => id));
      listed.set(database, ids);
    }
    return ids;
  };

  let waiting: Waiting[] = [];
  const known = new Set<T>();
  // Pages Notion does not list as rows. Most are templates, but a row deleted
  // after the export is still in it.
  const unlistedPages = new Set<T>();
  const later: Waiting[] = [];
  const unfit: T[] = [];
  for (const page of pages) {
    if (page.kind !== 'page' || !page.row) continue;
    const id = notionId(stem(page.path)) ?? '';
    const parent = notionParents?.get(id);
    let places = [...owners.byFolder(page)];
    if (parent) {
      if (parent.kind !== 'database' || !parent.parent) continue;
      const own = owners.byId(parent.parent);
      const both = places.filter((table) => own.has(table));
      places = both.length || places.length ? both : [...own];
      const ids = rowIds(parent.parent);
      if (ids?.has(id)) known.add(page);
      else if (ids) unlistedPages.add(page);
    }
    placesOf.set(page, places);
    if (!places.length) {
      leave(page, 'no-table');
      continue;
    }
    const target = page.titleLink ? linkedId(page.titleLink) : undefined;
    const properties = [...(page.properties ?? [])];
    const names = new Set(properties.map(([name]) => plain(name)));
    const fits = new Map<Kind, Fit>();
    for (const table of places) {
      const { columns, named } = indexOf(table);
      const candidates = new Set([
        ...(named.get(title(page.name)) ?? []),
        ...((page.titleLink && named.get(plain(page.titleLink))) || []),
        ...((target && named.get('\0' + target)) || []),
      ]);
      for (const kind of candidates) {
        const { values } = kind.rows[0]!;
        let agreed = 0;
        let shown = 0;
        let refused = false;
        let weak = false;
        for (const [name, property] of properties) {
          const at = columns.get(plain(name)) ?? -1;
          const cell = values[at];
          if (at < 1 || !property || cell === undefined) continue;
          const same = sameValue(property, cell);
          if (same) {
            agreed++;
            if (plain(cell)) shown++;
            if (timeOnOneSide(property, cell)) weak = true;
          } else if (same === false) {
            refused = true;
            break;
          }
        }
        if (refused) continue;
        const unlisted = [...columns].some(
          ([name, at]) => at > 0 && !names.has(name) && plain(values[at])
        );
        fits.set(kind, { agreed, shown, unlisted, weak: weak || unlisted });
      }
    }
    if ([...fits.values()].some(({ weak }) => !weak))
      for (const [kind, { weak }] of fits) if (weak) fits.delete(kind);
    for (const [kind, { agreed, unlisted }] of fits)
      if (!agreed && unlisted) fits.delete(kind);
    if (unlistedPages.has(page)) {
      for (const [kind, { shown }] of fits) if (!shown) fits.delete(kind);
      if (fits.size) later.push({ page, known: false, fits });
    } else if (fits.size) waiting.push({ page, known: known.has(page), fits });
    else unfit.push(page);
  }

  const settle = () => {
    let settled = false;
    const only = new Map<Kind, Waiting[]>();
    for (const entry of waiting) {
      if (entry.fits.size !== 1) continue;
      const [kind] = entry.fits.keys();
      only.set(kind!, [...(only.get(kind!) ?? []), entry]);
    }
    for (const [kind, entries] of only) {
      // A page Notion lists as a row, or one whose values fit, comes before
      // one that merely shows nothing to the contrary.
      const chosen = [
        entries,
        entries.filter(({ known }) => known),
        entries.filter(({ fits }) => fits.get(kind)!.shown),
      ].find((list) => list.length && list.length <= kind.free);
      for (const { page } of chosen ?? []) {
        const row = kind.rows[kind.rows.length - kind.free]!;
        kind.free--;
        paired.set(page, {
          row,
          table: kind.table,
          ...(kind.rows.length > 1 && { equals: kind.rows }),
        });
        settled = true;
      }
    }
    if (!settled) return false;
    const left: Waiting[] = [];
    for (const entry of waiting) {
      if (paired.has(entry.page)) continue;
      const before = entry.fits.size;
      for (const kind of [...entry.fits.keys()])
        if (!kind.free) entry.fits.delete(kind);
      if (entry.fits.size) left.push(entry);
      else if (before && !unlistedPages.has(entry.page)) unfit.push(entry.page);
    }
    waiting = left;
    return true;
  };
  while (settle());
  const wanted = new Set(waiting.flatMap(({ fits }) => [...fits.keys()]));
  for (const { page, fits } of waiting)
    leave(page, fits.size === 1 ? 'several-pages' : 'several-rows');
  // Only a row no other page may be of is left for a page Notion does not list.
  waiting = later.filter(({ fits }) => {
    for (const kind of [...fits.keys()])
      if (!kind.free || wanted.has(kind)) fits.delete(kind);
    return fits.size;
  });
  while (settle());
  // A page of another title than any row. The values may still leave one row
  // for it, as long as no other page may be of that row.
  const reworded = new Map<T, Kind[]>();
  for (const page of unfit) {
    const fitting: Kind[] = [];
    for (const table of placesOf.get(page)!) {
      const { columns, kinds } = indexOf(table);
      for (const kind of kinds) {
        if (!kind.free || wanted.has(kind)) continue;
        const { values } = kind.rows[0]!;
        if (!mayBeReworded(values[0] ?? '', page.name)) continue;
        const listed = new Set<number>();
        let agreed = 0;
        let refused = false;
        for (const [name, property] of page.properties ?? []) {
          const at = columns.get(plain(name)) ?? -1;
          const cell = values[at];
          if (at < 1 || !property || cell === undefined) continue;
          listed.add(at);
          const same = sameValue(property, cell);
          refused ||= same === false;
          // A box that is not ticked is what every new row has.
          if (
            same &&
            plain(cell) &&
            (property.type !== 'checkbox' || property.checked)
          )
            agreed++;
        }
        const unlisted = [...columns.values()].some(
          (at) => at > 0 && !listed.has(at) && plain(values[at])
        );
        if (!refused && !unlisted && agreed > 1) fitting.push(kind);
      }
    }
    if (fitting.length) reworded.set(page, fitting);
  }
  for (const [page, [kind, another]] of reworded) {
    // Of rows that read the same, none is told from the others.
    if (another || kind!.rows.length > 1) continue;
    if (
      [...reworded].some(
        ([other, kinds]) => other !== page && kinds.includes(kind!)
      )
    )
      continue;
    kind!.free--;
    paired.set(page, { row: kind!.rows[0]!, table: kind!.table });
  }
  const everyRowHasPage = (page: T) => {
    const places = placesOf.get(page)!;
    return (
      places.length > 0 &&
      places.every((table) =>
        indexOf(table).kinds.every(({ free }) => !free)
      ) &&
      // A CSV of one column leaves out the rows without a title.
      (title(page.name) !== 'Untitled' ||
        places.every(({ rows }) => (rows[0]?.values.length ?? 0) > 1))
    );
  };
  for (const page of unlistedPages)
    if (!paired.has(page))
      leave(page, everyRowHasPage(page) ? 'template' : 'likely-template');
  for (const page of unfit) {
    if (paired.has(page)) continue;
    const places = placesOf.get(page)!;
    const full = places.every((table) =>
      indexOf(table).kinds.every(({ free }) => !free)
    );
    const [table] = places;
    const columns = places.length === 1 ? table!.rows[0]?.values : undefined;
    if (full && known.has(page) && columns) {
      const claim = { table: table!, row: rowFromPage(page, columns) };
      added.set(page, claim);
      paired.set(page, claim);
      continue;
    }
    leave(page, everyRowHasPage(page) ? 'likely-template' : 'no-row');
  }
  return { paired, loose, added };
}
