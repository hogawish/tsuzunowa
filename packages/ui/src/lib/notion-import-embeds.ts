import {
  generateId,
  IdType,
  type DatabaseViewSortAttributes,
} from '@colanode/core';

import type { planNotionFields } from './notion-import-fields';
import { localPath, notionId, stem } from './notion-import-html';
import { cyclicPaths, linkedNotionId } from './notion-import-rows';

/**
 * A database on a page, as a workspace export writes it.
 *
 * An export of one page writes the rows of an embedded database into the page
 * as `table.collection-content`. An export of a whole workspace writes only a
 * reference: the database's name, a link to its file, and the columns its
 * filters and sorts use. The rows are in that database's CSV.
 */
export const databaseEmbedSelector = 'div.collection-content';

export type DatabaseEmbed = {
  /** Position among the page's elements matching databaseEmbedSelector. */
  index: number;
  name: string;
  /** The Notion ID of the database, from the link. */
  databaseId?: string;
  /**
   * The block is the database and not a linked view of it. A Notion database
   * written inside a page has the ID of the block that holds it, while a
   * linked view is a block of its own.
   */
  home: boolean;
  sorts: { column: string; direction: 'asc' | 'desc' }[];
  /** The export names the filtered columns and leaves their condition empty. */
  filters: string[];
  /** Holds something this reader does not know, so it must stay as it is. */
  unread: boolean;
};

export type DatabaseEmbedDifference = {
  /** The page the embedded database is on. */
  path: string;
  code:
    | 'linked-db-source-missing'
    | 'linked-db-source-ambiguous'
    | 'linked-db-parent-conflict'
    | 'linked-db-embed-unread'
    | 'linked-db-filters'
    | 'linked-db-sorts';
  /** The name of the embedded database, and the columns concerned. */
  setting: string;
};

export const databaseEmbedMessages: Record<
  DatabaseEmbedDifference['code'],
  string
> = {
  'linked-db-source-missing':
    'The database is not in the export. The link was kept as exported.',
  'linked-db-source-ambiguous':
    'More than one database in the export has this ID. The link was kept as exported.',
  'linked-db-parent-conflict':
    'The embedded home disagrees with an existing parent or another home. Existing hierarchy was kept; the block is shown as a view.',
  'linked-db-embed-unread':
    'The embedded database has an unknown structure. It was kept as exported.',
  'linked-db-filters':
    'The export names the filtered columns but not their conditions. The view shows every row.',
  'linked-db-sorts':
    'The column is missing, or its exported type does not give the order Notion used. This sort was not restored.',
};

type EmbedItem = {
  path: string;
  name: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  embeds?: DatabaseEmbed[];
};

const text = (node: Element | null | undefined) =>
  node?.textContent?.trim() ?? '';

/** Whether an element holds only these children, apart from white space. */
const holdsOnly = (node: Element, tags: string[], allowText = false) =>
  Array.from(node.childNodes).every((child) =>
    child.nodeType === 1
      ? tags.includes((child as Element).tagName)
      : allowText || child.nodeType !== 3 || !child.textContent?.trim()
  );

function readSettings(settings: Element) {
  const sorts: DatabaseEmbed['sorts'] = [];
  const filters: string[] = [];
  const tables = settings.querySelectorAll('table');
  if (tables.length !== 1 || !holdsOnly(settings, ['B', 'BR', 'TABLE'], true))
    return null;
  const labels = Array.from(settings.children).filter(
    (child) => child.tagName === 'B'
  );
  const prose = Array.from(settings.childNodes)
    .filter((child) => child.nodeType === 3)
    .map((child) => child.textContent)
    .join('')
    .trim();
  if (
    labels.length !== 1 ||
    !holdsOnly(labels[0]!, [], true) ||
    text(labels[0]) !== 'Metadata: Filters & Sorts' ||
    prose !== 'The following filters and sorts are applied to the database' ||
    !holdsOnly(tables[0]!, ['THEAD', 'TBODY', 'TR']) ||
    Array.from(tables[0]!.querySelectorAll('thead,tbody')).some(
      (section) => !holdsOnly(section, ['TR'])
    )
  )
    return null;
  for (const row of Array.from(tables[0]!.rows)) {
    const cells = Array.from(row.cells);
    if (
      !holdsOnly(row, ['TH', 'TD']) ||
      cells.some((cell) => !holdsOnly(cell, [], true))
    )
      return null;
    if (cells.length > 0 && cells.every((cell) => cell.tagName === 'TH')) {
      if (cells.map(text).join('|') !== 'Property name|Type|Condition')
        return null;
      else continue;
    }
    const [column, type, condition] = cells.map(text);
    if (cells.length !== 3 || !column) return null;
    if (type === 'Filter' && !condition) filters.push(column);
    else if (type === 'Sort' && condition === 'Ascending')
      sorts.push({ column, direction: 'asc' });
    else if (type === 'Sort' && condition === 'Descending')
      sorts.push({ column, direction: 'desc' });
    else return null;
  }
  return { sorts, filters };
}

function linkedDatabase(source: string, href: string) {
  const read = (path: string | null) => ({
    path,
    databaseId: path
      ? notionId(stem(path).replace(/_all$/i, ''))
      : linkedNotionId(href),
  });
  const linked = read(localPath(source, href));
  // Notion leaves a # in a database's name as it is, which cuts the path
  // short of its ID.
  return linked.path && !linked.databaseId
    ? read(localPath(source, href.replaceAll('#', '%23')))
    : linked;
}

export function readDatabaseEmbeds(
  fragment: DocumentFragment,
  source: string
): DatabaseEmbed[] {
  return Array.from(fragment.querySelectorAll(databaseEmbedSelector)).flatMap(
    (node, index) => {
      if (node.querySelector('table.collection-content')) return [];
      const children = Array.from(node.children);
      const links = children.filter((child) => child.tagName === 'A');
      const titles = children.filter((child) => child.tagName === 'H4');
      const settings = children.filter((child) => child.tagName === 'DIV');
      const read = settings[0]
        ? readSettings(settings[0])
        : { sorts: [], filters: [] };
      const href = links[0]?.getAttribute('href') ?? '';
      const { path, databaseId } = linkedDatabase(source, href);
      return [
        {
          index,
          name: text(titles[0]),
          databaseId,
          home: !!path && !!databaseId && notionId(node.id) === databaseId,
          sorts: read?.sorts ?? [],
          filters: read?.filters ?? [],
          unread:
            !read ||
            links.length !== 1 ||
            titles.length > 1 ||
            settings.length > 1 ||
            titles.some((title) => !holdsOnly(title, [], true)) ||
            links.some(
              (link) =>
                link.children.length !== 1 ||
                !holdsOnly(link, ['CODE']) ||
                Array.from(link.children).some(
                  (child) => !holdsOnly(child, [], true)
                )
            ) ||
            !holdsOnly(node, ['H4', 'A', 'BR', 'DIV']),
        },
      ];
    }
  );
}

/**
 * Whether the page of a database holds anything besides the database. A
 * database has no document, so that is kept on a page beside it. Where the
 * export wrote the database into the page, or a reference to its table, the
 * fragment is changed to show the database there.
 */
export function readDatabasePage(
  fragment: DocumentFragment,
  database: { path: string; columns?: string[] }
) {
  const id = notionId(stem(database.path));
  const isOwn = (node: Element) => {
    if (node.tagName === 'TABLE') {
      const owner = notionId(node.closest('[id]')?.id ?? '');
      return (
        (!owner || owner === id) &&
        Array.from((node as HTMLTableElement).rows[0]?.cells ?? []).every(
          (cell) => database.columns?.includes(text(cell))
        )
      );
    }
    const link =
      node.tagName === 'A' ? node : node.querySelector(':scope > a[href]');
    const target = linkedDatabase(
      database.path,
      link?.getAttribute('href') ?? ''
    );
    return (
      !!id &&
      target.databaseId === id &&
      (node.tagName !== 'A' ||
        (/\.csv$/i.test(target.path ?? '') && holdsOnly(node, ['CODE'])))
    );
  };
  for (const node of Array.from(
    fragment.querySelectorAll(
      `table.collection-content,${databaseEmbedSelector},a[href]`
    )
  )) {
    if (!fragment.contains(node) || !isOwn(node)) continue;
    const parent = node.parentElement;
    // Notion writes the filters of the database after the reference.
    for (const sibling of Array.from(parent?.children ?? []))
      if (sibling.tagName === 'DIV' && readSettings(sibling)) sibling.remove();
    parent?.querySelector(':scope > h4.collection-title')?.remove();
    const shown = node.ownerDocument.createElement('div');
    shown.setAttribute('data-notion-import-database', database.path);
    shown.setAttribute('data-notion-import-database-view', '');
    node.replaceWith(shown);
  }
  return (
    !!fragment.textContent?.trim() ||
    !!fragment.querySelector(
      'img,video,audio,iframe,embed,object,table,hr,input,a[href]'
    )
  );
}

/**
 * Finds the database behind each embedded one by its ID. The linked path is
 * not used: it often names an HTML file the export does not contain, while
 * the CSV with the same ID is there.
 */
export function resolveDatabaseEmbeds<T extends EmbedItem>(
  items: Iterable<T>,
  databases: ReadonlyMap<string, T | null>
) {
  const resolved: { item: T; embed: DatabaseEmbed; database: T }[] = [];
  const differences: DatabaseEmbedDifference[] = [];
  for (const item of items) {
    // A database has no document to show an embedded one in.
    if (item.kind === 'database') continue;
    for (const embed of item.embeds ?? []) {
      const database = embed.databaseId
        ? databases.get(embed.databaseId)
        : undefined;
      const code = embed.unread
        ? 'linked-db-embed-unread'
        : database === null
          ? 'linked-db-source-ambiguous'
          : !database
            ? 'linked-db-source-missing'
            : undefined;
      if (code)
        differences.push({ path: item.path, code, setting: embed.name });
      else resolved.push({ item, embed, database: database! });
    }
  }
  return { resolved, differences };
}

/**
 * Places a database nothing else could place on the page that holds it. Only
 * the block that is the database counts, and only when it is on one page: a
 * linked view says nothing about where its database belongs, and a synced
 * block can repeat the original on several pages.
 */
export function placeDatabasesAtHome<T extends EmbedItem>(
  resolved: readonly { item: T; embed: DatabaseEmbed; database: T }[],
  items: ReadonlyMap<string, T>,
  differences: DatabaseEmbedDifference[] = []
) {
  const homes = new Map<T, string | null>();
  for (const { item, embed, database } of resolved) {
    if (!embed.home) continue;
    const known = homes.get(database);
    homes.set(
      database,
      known === undefined || known === item.path ? item.path : null
    );
  }
  const proposed = new Map<string, string>();
  for (const { item, embed, database } of resolved) {
    if (
      embed.home &&
      (homes.get(database) === null ||
        (database.parent && database.parent !== item.path))
    )
      differences.push({
        path: item.path,
        code: 'linked-db-parent-conflict',
        setting: embed.name,
      });
  }
  for (const [database, home] of homes)
    if (home && !database.parent) proposed.set(database.path, home);
  const cycles = cyclicPaths(
    proposed.keys(),
    (path) => items.get(path)?.parent ?? proposed.get(path)
  );
  let placed = 0;
  for (const [path, home] of proposed) {
    if (cycles.has(path)) continue;
    items.get(path)!.parent = home;
    placed++;
  }
  return placed;
}

type ViewSort = Pick<DatabaseViewSortAttributes, 'fieldId' | 'direction'>;

/**
 * Maps exported sorts to the database's fields. A sort is kept only where the
 * exported type is known and both apps order it alike. A date kept as text
 * would sort by its spelling, and options have an order the ZIP does not have.
 */
function planSorts(
  embed: DatabaseEmbed,
  columns: readonly string[],
  fields: ReturnType<typeof planNotionFields>
) {
  const key = (value: string) => value.trim().normalize('NFC');
  const headings = columns.map(key);
  const sorts: ViewSort[] = [];
  const lost: string[] = [];
  for (const { column, direction } of embed.sorts) {
    const index = headings.indexOf(key(column));
    const planned = fields.find(
      (entry) => entry.column === index && !entry.isRangeEnd
    );
    const fieldId =
      index < 0 || index !== headings.lastIndexOf(key(column))
        ? undefined
        : index === 0
          ? 'name'
          : planned &&
              (planned.isSourceText ||
                ['number', 'date', 'boolean'].includes(planned.field.type))
            ? planned.field.id
            : undefined;
    if (!fieldId || sorts.some((sort) => sort.fieldId === fieldId))
      lost.push(column);
    else sorts.push({ fieldId, direction });
  }
  return { sorts, lost };
}

export type EmbedPlacement<T> = {
  item: T;
  embed: DatabaseEmbed;
  database: T;
  /** The block is the database itself, on the page it belongs to. */
  native: boolean;
  /** Set when the block needs a saved view of its own. */
  view?: { path: string; name: string; sorts: ViewSort[] };
};

/** Decides how each embedded database is shown, once every parent is known. */
export function planDatabaseEmbeds<
  T extends EmbedItem & { columns?: string[] },
>(
  resolved: readonly { item: T; embed: DatabaseEmbed; database: T }[],
  fields: ReadonlyMap<string, ReturnType<typeof planNotionFields>>
) {
  const differences: DatabaseEmbedDifference[] = [];
  /** Sorts of the database's own table, by the database's path. */
  const databaseSorts = new Map<string, ViewSort[]>();
  const homes = new Set<T>();
  const entries = resolved.map(({ item, embed, database }) => {
    const name = embed.name || database.name;
    const { sorts, lost } = planSorts(
      embed,
      database.columns ?? [],
      fields.get(database.path) ?? []
    );
    const report = (code: DatabaseEmbedDifference['code'], names: string[]) => {
      if (names.length)
        differences.push({
          path: item.path,
          code,
          setting: name + ': ' + names.join(', '),
        });
    };
    report('linked-db-filters', embed.filters);
    report('linked-db-sorts', lost);
    // One node cannot be in a document twice. A repeat is shown as a view.
    const native =
      embed.home && database.parent === item.path && !homes.has(database);
    if (native) {
      homes.add(database);
      if (sorts.length) databaseSorts.set(database.path, sorts);
    }
    return { item, embed, database, name, sorts, native };
  });
  const placements = entries.map(
    ({ name, sorts, ...entry }): EmbedPlacement<T> => ({
      ...entry,
      // Without a view of its own the block opens on the database's table,
      // which would then lend it a sort it did not have.
      ...(!entry.native &&
        (sorts.length > 0 || databaseSorts.has(entry.database.path)) && {
          view: {
            path: `${entry.item.path}#embedded-db-${entry.embed.index}#view`,
            name,
            sorts,
          },
        }),
    })
  );
  return { placements, databaseSorts, differences };
}

/** The saved form of sorts. Their order is the order of their IDs. */
export function savedSorts(sorts: readonly ViewSort[]) {
  return Object.fromEntries(
    sorts.map((sort, index) => {
      const id =
        String(index).padStart(4, '0') + generateId(IdType.ViewSort).slice(4);
      return [id, { id, ...sort }];
    })
  );
}
