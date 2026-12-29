import { attributes, type PlannedNode } from './checkpoint';
import { nameOf, readValues, type Plan } from './page-check';
import { dir, stem } from '../../packages/ui/src/lib/notion-import-html';

/**
 * A page that may be the text of a row the import left empty, or the row that
 * page may belong to. `decided` is set only when a newer reading of the export
 * settles on this one and on no other.
 */
export type Pairing = {
  database: PlannedNode | undefined;
  candidates: PlannedNode[];
  decided: PlannedNode | undefined;
};

const typeOf = (row: PlannedNode) => attributes(row).type;

/** A row the import took from the table alone. Its page was not found. */
export const isRowWithoutPage = (row: PlannedNode) =>
  /#row-\d+$/.test(row.path) && typeOf(row) === 'record';

export const isDetachedBody = (plan: Plan, row: PlannedNode) =>
  (plan.summary.rowBodyDifferences ?? []).some(({ path }) => path === row.path);

/**
 * A page whose row a plan could not tell, which it added as one more row. That
 * says which database the page belongs to, but not which row.
 */
export const isAddedRow = (plan: Plan, path: string) =>
  (
    (plan.summary as { addedRowPages?: { path: string }[] }).addedRowPages ?? []
  ).some((added) => added.path === path);

// "Tasks <id>.csv" keeps the pages of its rows in "Tasks/".
const folderOf = (database: string) =>
  stem(database)
    .replace(/_all$/i, '')
    .replace(/ [0-9a-f]{32}$/i, '');

/** The database whose folder in the export holds this page. */
function databaseAround(plan: Plan, page: PlannedNode) {
  const reported = (plan.summary.rowBodyDifferences ?? []).find(
    ({ path }) => path === page.path
  )?.databasePath;
  if (reported) return plan.byPath(reported);
  const folder = dir(page.path).slice(0, -1);
  if (!folder) return undefined;
  const found = (
    plan.db
      .prepare(
        `SELECT * FROM nodes WHERE (path=? OR path=? OR path>? AND path<?)
           AND json_extract(attrs, '$.type')='database'`
      )
      .all(
        folder + '.csv',
        folder + '.html',
        folder + ' ',
        folder + '!'
      ) as unknown as PlannedNode[]
  ).filter(({ path }) => !path.includes('#') && folderOf(path) === folder);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Whether the row the import made and the row a newer reading made can be the
 * same line of the table: the same title, and no column where both hold a
 * value of the same type and the values differ.
 */
function sameLine(
  old: Plan,
  row: PlannedNode,
  newer: Plan,
  planned: PlannedNode
) {
  const before = attributes(row);
  const after = attributes(planned);
  if (before.type !== 'record' || after.type !== 'record') return false;
  if (nameOf(before) !== nameOf(after)) return false;
  const oldFields = old.fields(row);
  const newFields = newer.fields(planned);
  const typed = new Map(
    Object.values(newFields).map((field) => [field.name, field.type])
  );
  const left = readValues(before.fields, oldFields, (id) => old.name(id));
  const right = readValues(after.fields, newFields, (id) => newer.name(id));
  return Object.values(oldFields).every(
    ({ name, type }) =>
      typed.get(name) !== type ||
      !left.has(name) ||
      !right.has(name) ||
      left.get(name) === right.get(name)
  );
}

/** The rows that a page outside its database may be the text of. */
export function rowsForPage(
  old: Plan,
  page: PlannedNode,
  newer?: Plan
): Pairing {
  const planned = newer?.byPath(page.path);
  const holder =
    newer && planned && typeOf(planned) === 'record'
      ? newer.byId(planned.parent_id)
      : undefined;
  const joined = holder && !isAddedRow(newer!, page.path);
  const database = holder ? old.byPath(holder.path) : databaseAround(old, page);
  if (!database) return { database, candidates: [], decided: undefined };
  const empty = old.children(database.id).filter(isRowWithoutPage);
  // A row the newer reading gave a page is no longer read from the table
  // alone. This page took one of those, or none of them.
  const left = newer
    ? empty.filter((row) => !newer.byPath(row.path) === !!joined)
    : empty;
  const same = joined
    ? left.filter((row) => sameLine(old, row, newer!, planned!))
    : [];
  return {
    database,
    candidates: same.length ? same : left,
    decided: same.length === 1 ? same[0] : undefined,
  };
}

/** The pages that may hold the text of a row the import left empty. */
export function pagesForRow(
  old: Plan,
  row: PlannedNode,
  newer?: Plan
): Pairing {
  const database = old.byId(row.parent_id);
  const pages: PlannedNode[] = [];
  const same: PlannedNode[] = [];
  if (!database) return { database, candidates: pages, decided: undefined };
  const planned = newer?.byPath(database.path);
  const joined = new Set(
    planned && newer!.children(planned.id).map(({ path }) => path)
  );
  const folder = folderOf(database.path) + '/';
  for (const { path, databasePath } of old.summary.rowBodyDifferences ?? []) {
    if (
      databasePath !== database.path &&
      !joined.has(path) &&
      dir(path) !== folder
    )
      continue;
    const page = old.byPath(path);
    if (!page || typeOf(page) !== 'page') continue;
    const pairing = rowsForPage(old, page, newer);
    if (pairing.database?.id !== database.id) continue;
    if (!pairing.candidates.some(({ id }) => id === row.id)) continue;
    pages.push(page);
    if (pairing.decided?.id === row.id) same.push(page);
  }
  return {
    database,
    candidates: same.length ? same : pages,
    decided: same.length === 1 ? same[0] : undefined,
  };
}
