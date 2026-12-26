import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { meta, saveHarvestCheckpoint } from './checkpoint';
import {
  harvestParents,
  parentsFileSchema,
  type NotionKind,
} from './notion-parents';
import { archiveDatabaseId, harvestRows, rowsFileSchema } from './notion-rows';
import { type PlanSummary } from './plan';
import {
  notionFoldedIds,
  notionId,
  stem,
} from '../../packages/ui/src/lib/notion-import-html';

type Parents = ReturnType<typeof parentsFileSchema.parse>;
type Rows = ReturnType<typeof rowsFileSchema.parse>;

/**
 * Ask Notion about what one plan could not settle from the archive alone:
 * the parent of every page it could not place, and the rows of every
 * database whose row bodies it could not join to a row.
 *
 * What is already known is passed in rather than asked for again. A file
 * left in the output directory by an earlier run is read first, and
 * whatever the run was configured with stands in where there is none, so
 * the answers of every round accumulate in one place instead of being
 * merged by hand afterwards.
 */
export async function harvestForPlan({
  db,
  summary,
  output,
  token,
  parents: configuredParents,
  rows: configuredRows,
  log = (line: string) => void process.stderr.write(line),
}: {
  db: DatabaseSync;
  summary: PlanSummary;
  output: string;
  token: string;
  parents?: Parents;
  rows?: Rows;
  log?: (line: string) => void;
}) {
  // Only the items the archive could not place are worth asking about.
  const unresolved = new Set([
    ...summary.unresolvedParents,
    ...summary.ambiguousFolderParents,
  ]);
  const rows = db
    .prepare('SELECT path, parent_id, attrs, source_id FROM nodes')
    .all() as {
    path: string;
    parent_id: string;
    attrs: string;
    source_id: string | null;
  }[];
  const items = new Map<string, { id: string; kind: NotionKind }>();
  // Where the walk is allowed to stop: an archive page, which is the
  // one kind of node that lists whatever is under it. A database shows
  // its rows and views, a record shows its own document, and neither
  // puts a child on any screen, so an ancestor that is one of those is
  // passed over and the asking carries on above it. Notion calls a
  // database row a page, so its word is not enough here; the archive's
  // own reading of the file is what the plan will go by.
  const placeable = new Set<string>();
  const knownKinds = new Map<string, NotionKind>();
  for (const row of rows) {
    if (!/\.(html?|md|csv)$/i.test(row.path)) continue;
    const type = (JSON.parse(row.attrs) as { type?: string }).type;
    const kind: NotionKind = type === 'database' ? 'database' : 'page';
    const own =
      type === 'database'
        ? (row.source_id ?? archiveDatabaseId(row.path))
        : notionId(stem(row.path));
    if (own) knownKinds.set(own, kind);
    if (own && type === 'page') placeable.add(own);
    // The owners folded into this name have no row of their own, so no
    // row is ever unresolved on their behalf. Collect them from every
    // path, before the filter, or the walk up the parents still ends at
    // the first one.
    for (const owner of notionFoldedIds(stem(row.path)))
      if (!items.has(owner)) items.set(owner, { id: owner, kind: 'unknown' });
    if (row.parent_id !== summary.rootId && !unresolved.has(row.path)) continue;
    if (own) items.set(own, { id: own, kind });
  }
  for (const seed of meta<{ id: string; kind: NotionKind }[]>(
    db,
    'source-roots'
  ) ?? [])
    if (!items.has(seed.id)) items.set(seed.id, seed);
  for (const [id, item] of items) item.kind = knownKinds.get(id) ?? item.kind;
  const asked = new Set(items.keys());
  const file = join(output, 'notion-parents.json');
  // Hours of reading, kept where a second run can pick it up.
  const earlier = existsSync(file)
    ? parentsFileSchema.parse(JSON.parse(await readFile(file, 'utf8')))
    : configuredParents;
  const ask = (
    round: { id: string; kind: NotionKind }[],
    resume: typeof earlier
  ) =>
    harvestParents({
      items: round,
      token,
      resume,
      refresh: new Set(
        round
          .filter(
            ({ id, kind }) =>
              kind === 'unknown' &&
              !placeable.has(id) &&
              resume?.parents[id] &&
              !resume.parents[id]!.title &&
              !resume.parents[id]!.objectKind
          )
          .map(({ id }) => id)
      ),
      save: (progress) => saveHarvestCheckpoint(file, progress),
      onProgress: (done, total) => {
        if (done % 100 === 0 || done === total)
          log(`Read ${done}/${total} Notion parents.\n`);
      },
    });
  let harvested = await ask([...items.values()], earlier);
  // An answer can name an ancestor the archive has no file for, or one it
  // holds as a database, which shows only its own rows and views. Nothing
  // placed under either can be reached, so a usable owner is further up.
  // One round of asking only ever climbs one level, so keep going until
  // the answers stop naming an ancestor that has not been asked about.
  let frontier = [...items.keys()];
  for (let round = 2; ; round++) {
    const next: { id: string; kind: NotionKind }[] = [];
    for (const id of frontier) {
      const parent = harvested.parents[id]?.parent;
      if (!parent || asked.has(parent)) continue;
      if (placeable.has(parent)) continue;
      asked.add(parent);
      // Nothing in the archive says what an unexported ancestor is, so
      // it is asked about as a block, which answers for either.
      next.push({ id: parent, kind: knownKinds.get(parent) ?? 'unknown' });
    }
    if (!next.length) break;
    log(`Following ${next.length} more Notion ancestors (round ${round}).\n`);
    harvested = await ask(next, harvested);
    frontier = next.map(({ id }) => id);
  }
  await saveHarvestCheckpoint(file, harvested);

  // A row body the archive could not place needs its database's rows:
  // the row IDs are what tell the bodies apart, and a database answers
  // for all of its rows at once.
  const wanted = new Set<string>();
  for (const difference of summary.rowBodyDifferences ?? []) {
    const owner = difference.databasePath
      ? archiveDatabaseId(difference.databasePath)
      : notionId(stem(difference.path));
    if (!owner) continue;
    const placed = difference.databasePath
      ? owner
      : harvested.parents[owner]?.kind === 'database'
        ? harvested.parents[owner]!.parent
        : undefined;
    if (placed) wanted.add(placed);
    // A table of a database that has several is read through the database.
    if (difference.databasePath)
      for (const id of notionFoldedIds(
        stem(difference.databasePath).replace(/_all$/i, '')
      ))
        if (harvested.parents[id]?.objectKind === 'database') wanted.add(id);
  }
  // Every other database is still worth its schema: the export says what a
  // cell reads like, never what the column is, so a column whose cells the
  // import cannot type has nowhere else to learn its type from.
  const schemas = new Set<string>();
  for (const row of rows) {
    if (!/\.(html?|md|csv)$/i.test(row.path)) continue;
    if ((JSON.parse(row.attrs) as { type?: string }).type !== 'database')
      continue;
    const own = row.source_id ?? archiveDatabaseId(row.path);
    if (own && !wanted.has(own)) schemas.add(own);
  }
  const rowsFile = join(output, 'notion-rows.json');
  const earlierRows = existsSync(rowsFile)
    ? rowsFileSchema.parse(JSON.parse(await readFile(rowsFile, 'utf8')))
    : configuredRows;
  const harvestedRows = await harvestRows({
    databases: [...wanted],
    schemas: [...schemas],
    token,
    resume: earlierRows,
    save: (progress) => saveHarvestCheckpoint(rowsFile, progress),
    onProgress: (done: number, total: number) => {
      if (done % 10 === 0 || done === total)
        log(`Read ${done}/${total} Notion databases.\n`);
    },
  });
  await saveHarvestCheckpoint(rowsFile, harvestedRows);
  return {
    parents: harvested,
    rows: harvestedRows,
    counts: {
      file,
      asked: asked.size,
      resolved: Object.keys(harvested.parents).length,
      missing: harvested.missing.length,
      rowsFile,
      databasesAsked: wanted.size,
      schemasAsked: schemas.size,
      rowsRead: Object.values(harvestedRows.databases).reduce<number>(
        (total, database) => total + database.rows.length,
        0
      ),
      databasesMissing: harvestedRows.missing.length,
    },
  };
}
