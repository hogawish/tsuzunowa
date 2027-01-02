import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { JSDOM } from 'jsdom';

import {
  generateFractionalIndex,
  generateId,
  IdType,
  type NodeAttributes,
  type DatabaseViewAttributes,
  FileStatus,
} from '@colanode/core';

import { documentText, type ArchiveFile } from './archive';
import { putMeta } from './checkpoint';
import { placeDataSources } from './data-sources';
import {
  DESTINATION_LINK_ATTRIBUTE,
  PLACEHOLDER_PARENT_ID,
  plannedHref,
} from './destination';
import { MUTATION_LIMIT, planDocument } from './document-updates';
import type { ParentsFile } from './notion-parents';
import {
  archiveDatabaseId,
  bindRows,
  type NotionDatabase,
  type RowsFile,
} from './notion-rows';
import {
  createValueWriter,
  relatedDatabases,
  valueFields,
  type NotionTable,
  type NotionValues,
} from './notion-values';
import {
  mayBeRow,
  pairRowsByValues,
  rowFromPage,
  type LooseRowReason,
} from './pair-by-values';
import { rowFolderOwners } from './row-folders';
import {
  rowsWithoutBody,
  type RowsWithoutBody,
  type UndecidedRows,
} from './rows-without-body';
import type { MergedTable } from './source-tables';
import {
  archiveNamespace,
  sameArchiveSource,
  type SourceUnion,
} from './source-union';
import { isExportAttachment } from './split-export';
import { mapContentsToBlocks } from '../../packages/client/src/lib/editor';
import type {
  SourceConflict,
  SourceVersion,
} from '../../packages/notion-migration/src/source-union.mjs';
import { readImageLayout } from '../../packages/ui/src/lib/image-layout';
import {
  planNotionCalculations,
  type Calculation,
  type UnknownResult,
} from '../../packages/ui/src/lib/notion-import-calculations';
import {
  databaseEmbedMessages,
  databaseEmbedSelector,
  placeDatabasesAtHome,
  planDatabaseEmbeds,
  readDatabaseEmbeds,
  readDatabasePage,
  resolveDatabaseEmbeds,
  savedSorts,
  type DatabaseEmbed,
  type DatabaseEmbedDifference,
} from '../../packages/ui/src/lib/notion-import-embeds';
import {
  buildNotionRecordFields,
  planNotionFields,
  readRelationTargets,
  readShownDay,
  replaceWithCalculation,
  type NotionImportRow,
  type RelationLookup,
  type TypedFromApi,
  addPossibleDuplicateColumn,
} from '../../packages/ui/src/lib/notion-import-fields';
import {
  cleanName,
  dir,
  findLinkedBlocks,
  iconMimeType,
  linkedBlockId,
  localPath,
  missingIconsWarning,
  notionId,
  notionNestingError,
  notionTemplate,
  parseNotionCsv,
  parseNotionDocument,
  readBlockLinks,
  readNotionBlocks,
  readNotionChildPaths,
  relationDifferences,
  relationsWithheldWarning,
  restoreNotionChildParents,
  rowValuesTable,
  rowValuesWarning,
  scanNotionAttachments,
  stem,
  tableOfContentsWarning,
  type NotionPageIcon,
  unresolvedNotionParentPage,
  unresolvedNotionParents,
} from '../../packages/ui/src/lib/notion-import-html';
import { readRollupNames } from '../../packages/ui/src/lib/notion-import-rollups';
import {
  cyclicPaths,
  exactFolderParent,
  folderIndex,
  linkedDatabaseOwner,
  archiveLinkId,
  databasePagesById,
  linkedNotionId,
  matchLinkedDatabase,
  notionCsvFolderStem,
  readCollections,
  selectRowBodies,
  shortStem,
  unnamedRowFolders,
  wholeNotionTable,
  type Collection,
  type CollectionRow,
  type CsvTable,
  type LinkedDatabaseDifference,
  type LinkedDatabaseProjection,
  type RowBodyDifference,
} from '../../packages/ui/src/lib/notion-import-rows';

export type NotionParent = ParentsFile['parents'][string];

type Item = NotionImportRow & {
  id: string;
  path: string;
  name: string;
  kind: 'page' | 'database' | 'record';
  parent?: string;
  html?: string;
  icon?: NotionPageIcon;
  collections?: Collection[];
  inline?: Map<number, string>;
  inlineViews?: Set<number>;
  embeds?: DatabaseEmbed[];
  /** What each embedded database shows, by its place on the page. */
  embedTargets?: Map<number, { path: string; native: boolean }>;
  /** The ID the archive marks this database with, for paths that carry none. */
  sourceId?: string;
  columns?: string[];
  widths?: (number | undefined)[];
  records?: string[];
  linkedBody?: string;
  /** The archive marks this page as a row of some database. */
  row?: boolean;
  /** The page has text, media or pages of its own. */
  hasContent?: boolean;
  /** The database whose page held this text. */
  textOf?: { path: string; columns?: string[] };
  /** Added beside the rows of the table, one of which may be the same row. */
  possibleDuplicate?: boolean;
  /** The address of a title that is one link. */
  titleLink?: string;
  /**
   * No file of its own: a page standing in for an ancestor Notion names but
   * the export left out, so the items below it keep their nesting, or a page
   * made to hold others, which then says in `text` what they are.
   */
  standIn?: { notionId?: string; text?: string };
  metadata?: Record<string, string>;
  ambiguousPropertyTypes?: Map<string, Set<string>>;
};

/** A template of a database, for a later move into real templates. */
export type ImportedTemplate = {
  path: string;
  id: string;
  notionId: string;
  databasePath: string;
  databaseId: string;
  notionDatabaseId: string;
};

/** Whether a page has more than its title and its values. */
const hasContent = (body: DocumentFragment) =>
  !!body.textContent?.trim() ||
  !!body.querySelector(
    'img,video,audio,iframe,embed,object,table,hr,input,a[href]'
  );

export type LooseRowPage = {
  path: string;
  /** The database it is kept beside, where only one can be meant. */
  databasePath?: string;
  reason: LooseRowReason;
  /** Why a page of an unknown row was not added as a row. */
  notAdded?: NotAddedReason;
};

export type NotAddedReason =
  /** It has nothing that the rows of the table do not have already. */
  | 'empty'
  /** Every row it could be has its page, so it is most likely a template. */
  | 'fits-no-row';

/** A row page without a row that became a row of its own. */
export type AddedRowPage = {
  path: string;
  databasePath: string;
  reason: LooseRowReason;
  /** The column of the database that tells these rows from the others. */
  markedBy?: string;
};

/**
 * Pages that hold the text of a row, of which only the row is not known. The
 * other reasons are those of templates, or name no database.
 */
const ROW_TEXT_REASONS: ReadonlySet<LooseRowReason> = new Set([
  'several-rows',
  'several-pages',
  'no-row',
]);

const looseRowMessages: Record<LooseRowReason, string> = {
  'no-values':
    'The export gives this page no values, and no row is left that it could be.',
  template:
    'This page is a template of its database: Notion does not list it as a row, and every row has its page.',
  'likely-template':
    'This page is most likely a template of its database, but it may be a row.',
  'several-rows':
    'Rows with different values fit this page, and the export does not say which is its own.',
  'several-pages':
    'More pages fit a row of the database than it has rows like it.',
  'no-row': 'No row of the database has the title and values of this page.',
  'no-table': 'The export has no table this page could be a row of.',
};

export type DatabaseColumnTypes = {
  source: { path: string };
  destination: { id: string };
  notionApi?: { databaseId: string; fetchedAt: string };
  columns: {
    name: string;
    sourceIndex?: number;
    ambiguousHeading?: boolean;
    sourceTypes: { type: string; rows: number }[];
    apiTypes?: { name: string; type: string; options?: string[] }[];
    ambiguousRows: number;
    destination?: { id: string; type: string; rangeEndId?: string };
  }[];
};

function describeColumns(
  database: Item,
  rows: Item[],
  planned: ReturnType<typeof planNotionFields>,
  api?: {
    databaseId: string;
    fetchedAt: string;
    fields: NotionDatabase['fields'];
  }
): DatabaseColumnTypes {
  const evidence = new Map<
    string,
    { types: Map<string, number>; ambiguousRows: number }
  >();
  for (const row of rows) {
    for (const [name, property] of row.properties ?? []) {
      const observed = evidence.get(name) ?? {
        types: new Map<string, number>(),
        ambiguousRows: 0,
      };
      const types = property
        ? [property.type]
        : (row.ambiguousPropertyTypes?.get(name) ?? []);
      if (!property) observed.ambiguousRows++;
      for (const type of types)
        observed.types.set(type, (observed.types.get(type) ?? 0) + 1);
      evidence.set(name, observed);
    }
  }
  const headings = database.columns ?? [];
  const occurrence = new Map<string, number>();
  const key = (value: string) => value.trim().normalize('NFC');
  const apiTypes = new Map<
    string,
    { name: string; type: string; options?: string[] }[]
  >();
  for (const [name, field] of Object.entries(api?.fields ?? {})) {
    const canonical = key(name);
    const sameName = apiTypes.get(canonical) ?? [];
    sameName.push({ name, ...field });
    apiTypes.set(canonical, sameName);
  }
  for (const heading of headings) {
    const name = key(heading);
    occurrence.set(name, (occurrence.get(name) ?? 0) + 1);
  }
  const describe = (name: string) => {
    const observed = evidence.get(key(name));
    const fromApi = apiTypes.get(key(name));
    return {
      sourceTypes: [...(observed?.types ?? [])]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([type, rows]) => ({ type, rows })),
      ambiguousRows: observed?.ambiguousRows ?? 0,
      ...(fromApi && { apiTypes: fromApi }),
    };
  };
  const columns: DatabaseColumnTypes['columns'] = headings.map(
    (name, sourceIndex) => {
      const field =
        sourceIndex === 0
          ? { id: 'name', type: 'name' }
          : planned[sourceIndex - 1]!.field;
      return {
        name,
        sourceIndex,
        ...((occurrence.get(key(name)) ?? 0) > 1 && { ambiguousHeading: true }),
        ...describe(name),
        destination: {
          id: field.id,
          type: field.type,
          ...(planned.find(
            (entry) => entry.isRangeEnd && entry.column === sourceIndex
          ) && {
            rangeEndId: planned.find(
              (entry) => entry.isRangeEnd && entry.column === sourceIndex
            )!.field.id,
          }),
        },
      };
    }
  );
  for (const name of new Set([...evidence.keys(), ...apiTypes.keys()])) {
    if (!occurrence.has(name)) columns.push({ name, ...describe(name) });
  }
  return {
    source: { path: database.path },
    destination: { id: database.id },
    ...(api && {
      notionApi: { databaseId: api.databaseId, fetchedAt: api.fetchedAt },
    }),
    columns,
  };
}

/** Where a node came from, and what the import could not settle about it. */
export const NOTION_ID = 'notion.id';
export const NOTION_URL = 'notion.url';
export const IMPORT_RESERVATION = 'import.reservation';
/** On a template: its database in Notion, and that database once imported. */
export const NOTION_TEMPLATE_OF = 'notion.template.database';
export const TEMPLATE_OF = 'import.template.database';

/**
 * The Notion page an archive path was made from. A database's rows arrive
 * in a companion CSV whose name carries the database's own id with _all
 * after it, so that suffix is not part of the id.
 */
export const archiveSourceId = archiveDatabaseId;

export type PlanDifference = {
  code: string;
  count?: number;
  source?: { path: string };
  setting?: string;
  message?: string;
  reason?: RowBodyDifference['reason'];
  /** The rows of the source database it is about, by name. */
  rows?: string[];
};

export type PlanSummary = {
  rootId: string;
  sourceConflicts?: SourceConflict[];
  sourceAliases?: number;
  /** Pages whose exports differ, and the one written last, which is used. */
  sourceVersions?: SourceVersion[];
  /** Databases exported more than once, and what joining their rows did. */
  sourceTables?: ({ path: string } & Pick<
    MergedTable,
    'columns' | 'changed' | 'added' | 'unplaced'
  >)[];
  calloutDifferences?: { path: string; code: string }[];
  archiveEntries: number;
  pages: number;
  databases: number;
  records: number;
  tableViews: number;
  /** Embedded tables restored as a view of the database they show. */
  linkedDatabaseViews: number;
  linkedDatabaseDifferences?: {
    path: string;
    code: LinkedDatabaseDifference;
  }[];
  /** Embedded tables shown as the whole database they belong to. */
  wholeDatabaseViews: number;
  /**
   * Embedded tables the strict reading refused, shown as the rows they
   * listed because every one of those rows became a distinct record in
   * the database behind the table.
   */
  restoredViews: number;
  /** How the database behind an otherwise unmatched embedded table was read. */
  linkedDatabaseOwners?: {
    path: string;
    outcome:
      | 'database'
      | 'spread'
      | 'ambiguous'
      | 'conflict'
      | 'untraced'
      | 'owns-rows';
    rows: number;
    traced: number;
    resolved: number;
    databasePath?: string;
    /** Each place the rows are stored, when a table's rows are spread. */
    spreadPaths?: string[];
    match?: 'exact' | 'shortened';
    /** What the strict reading objected to, when it objected. */
    code?: string;
    /** The table carried a column the database has no place for. */
    extraColumns?: boolean;
  }[];
  /**
   * Embedded databases that showed no rows and whose source is not certain, so
   * only their headings are in the text. Left out when there were none.
   */
  emptyDatabaseViews?: {
    /** The page or row the table is on. */
    path: string;
    page: string;
    name: string;
    /** Databases with the same name or with all of its columns. */
    candidates: { path: string; name: string }[];
  }[];
  /**
   * Embedded databases the export wrote as a reference to another file, as a
   * workspace export does. Left out when there were none.
   */
  databaseEmbeds?: {
    /** Shown as the database itself, on the page that holds it. */
    homes: number;
    /** Shown as a view of a database held elsewhere. */
    views: number;
    /** Blocks and database tables whose sort was restored. */
    sorted: number;
    /** Databases placed by their own block, not by an exact folder path. */
    parents: number;
  };
  databaseEmbedDifferences?: DatabaseEmbedDifference[];
  attachments: number;
  /** Export-folder uploads with no supported imported attachment reference. */
  unassignedExportAttachments?: number;
  attachmentBytes: number;
  /** Icons that are not in the archive or that the app cannot show. */
  missingIcons?: number;
  rewrittenLinks: number;
  largeDocuments: {
    path: string;
    kind: 'page' | 'record';
    singleRequestBytes: number;
    updates: number;
    status: 'split' | 'blocked';
  }[];
  oversizedFiles: {
    path: string;
    name: string;
    size: number;
  }[];
  /** The deepest HTML nesting any one document held, and where it was. */
  deepestNesting: { path: string; depth: number } | null;
  nestingFailures: { path: string; depth: number | null; message: string }[];
  blockedDocuments: number;
  warnings: string[];
  fieldFallbacks: { path: string; name: string }[];
  /** Columns the exported rows could not type, built from Notion's schema. */
  fieldsTypedFromApi: ({ path: string } & TypedFromApi)[];
  /**
   * Columns Notion has that the export's tables do not, by database. Their
   * values are not imported. Left out when there were none.
   */
  columnsNotExported?: {
    path: string;
    name: string;
    type: string;
    /** Rows whose own page shows the column. */
    rows?: number;
  }[];
  /**
   * What was read from Notion for the columns the export left out. Left out
   * when the run was given no such values.
   */
  addedFromNotion?: {
    /** When the first and the last of them were read. */
    readFrom: string;
    readTo: string;
    databases: number;
    columns: number;
    /** Cells with a value. */
    values: number;
    /** Exported rows of those databases that Notion no longer had. */
    rowsNotRead: number;
    /** Values that Notion could not give, or not whole. */
    incomplete: number;
    /** Results that may name a row this import does not hold. */
    withheld: number;
  };
  /**
   * Databases whose columns in Notion are not known here, so a column their
   * export left out is only found where the page of a row shows it.
   */
  databasesWithoutSchema?: number;
  /**
   * The formulas and rollups of Notion: those that go on calculating, and
   * why the others stay text. The examples hold values of the export.
   */
  calculations?: ({ path: string } & DistributiveOmit<
    Calculation,
    'databaseId'
  >)[];
  /**
   * Rows a relation cell names that its column was not made to point at.
   * None of this is written into the records, so the report that stays with
   * the run is the only place it is kept, for whoever is running the import.
   */
  relationsWithheld: {
    /**
     * The database, and the row whose cell it is. A row whose database is
     * not settled is a page, and has none.
     */
    database?: string;
    path: string;
    /** The column, the cell as written, and the row it names. */
    name: string;
    value: string;
    target: string;
    /** 'not-checked' is a rollup whose words nothing could account for. */
    reason: 'not-found' | 'other-database' | 'not-checked';
    /** Set when a column of rollups held it and not the relation itself. */
    rollup?: boolean;
  }[];
  /** How many of them there are, which belongs in a summary read at a glance. */
  relationsWithheldCount: number;
  /**
   * The clock a time of day was read on, and whether the run named it. Named
   * nowhere, it is the machine's own, and the same export then imports
   * differently on a machine set to another zone.
   */
  timeZone: { zone: string; fromRun: boolean };
  rowBodyDifferences: RowBodyDifference[];
  /** Rows, by database, that have values but whose page is not in the export. */
  rowsWithoutBody?: RowsWithoutBody[];
  /**
   * Rows, by database, whose page may be one of the pages the export has but
   * does not say which. Those pages are kept apart.
   */
  rowsWithUndecidedBody?: UndecidedRows[];
  ambiguousFolderParents: string[];
  unresolvedParents: string[];
  /** Nodes that carry a reservation the plan could not settle. */
  reservedNodes?: number;
  /** Parents taken from the Notion API instead of the archive layout. */
  notionApiParents: number;
  /** Unplaced items whose immediate API parent is a database. */
  notionApiDatabaseParents: number;
  /** Existing database ancestors passed over to find a visible parent. */
  notionApiHiddenParents: number;
  /** Items under a row that were added to the end of its text. */
  rowChildrenShown: number;
  /** Files of a file property that were attached to the text of their row. */
  rowPropertyFiles: number;
  /** Pages made for ancestors Notion names that the export left out. */
  notionStandInParents: number;
  /** Pages the archive marks as rows that no database claimed. */
  unclaimedRowPages: number;
  /** Row pages that became pages of their own, and why. */
  looseRowPages?: LooseRowPage[];
  /** Row pages added as rows, because the row they are of is not known. */
  addedRowPages?: AddedRowPage[];
  templates?: ImportedTemplate[];
  /** Rows, in all databases, that no page of the export was joined to. */
  rowsWithoutPage?: number;
  /** Rows Notion lists that the CSV left out, made from their pages. */
  rowsAddedFromPages?: number;
  /** Row pages without a database whose values were written into their text. */
  rowValuePages?: number;
  /** Row bodies paired to a row by title alone, when that was allowed. */
  titlePairedRows: number;
  /** Row bodies bound to their row by the ID Notion holds for it. */
  notionBoundRows: number;
  /** Row bodies whose title and values leave one row, and no other page. */
  valuePairedRows?: number;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

type PlannedTable = {
  item: Item;
  rows: Item[];
  columns: ReturnType<typeof planNotionFields>;
  apiId?: string | null;
  apiSource?: NotionDatabase | null;
  /** The values read from Notion for this database, where there are any. */
  table?: NotionTable;
  apiFields?: NotionDatabase['fields'];
  unrounded?: Map<string, Map<string, UnknownResult>>;
};

/** What Notion says of each column, from both places it was read. */
const mergeFields = (
  first: NotionDatabase['fields'],
  second: NotionDatabase['fields']
): NotionDatabase['fields'] => ({
  ...first,
  ...Object.fromEntries(
    Object.entries(second).map(([name, field]) => [
      name,
      first[name]?.type === field.type ? { ...first[name], ...field } : field,
    ])
  ),
});

/** The formulas and rollups that give what the export shows in every row. */
function planCalculations(tables: readonly PlannedTable[]) {
  const calculates = ({ apiFields }: PlannedTable) =>
    Object.values(apiFields ?? {}).some(
      ({ expression, rollup }) => expression || rollup
    );
  const needed = new Set<string>();
  for (const { item, columns } of tables.filter(calculates)) {
    needed.add(item.id);
    for (const { field } of columns)
      if (field.type === 'relation' && field.databaseId)
        needed.add(field.databaseId);
  }
  return planNotionCalculations(
    tables
      .filter(({ item }) => needed.has(item.id))
      .map(({ item, rows, columns, apiFields, unrounded }) => ({
        id: item.id,
        fields: columns.map(({ field }) => field),
        records: rows.map((row) => ({
          id: row.id,
          name: row.name,
          fields: buildNotionRecordFields(columns, row),
        })),
        settings: apiFields ?? {},
        unrounded,
      })),
    readShownDay
  );
}

/**
 * Notion stops an exported linked view at this many rows. A table that
 * reaches it was cut by the export, so its rows are not the rows the view
 * showed and cannot stand for the selection.
 */
const exportedRowLimit = 1000;

function viewFor(
  database: Pick<Item, 'id' | 'widths' | 'records'>,
  fields: string[],
  /** The column holding the last day of a date column's ranges, by its ID. */
  rangeEnds: ReadonlyMap<string, string>,
  /**
   * Columns of text kept for the cells another column could not hold, or for
   * the results that a calculated column had in Notion. They are there so that
   * nothing is lost, and shown when somebody asks for them.
   */
  kept: ReadonlySet<string>
): DatabaseViewAttributes {
  let index: string | null = null;
  const entries = fields.flatMap((id, column) => {
    const width = column > 0 ? database.widths?.[column] : undefined;
    const end = rangeEnds.get(id);
    return [id, ...(end ? [end] : [])].map((shown) => {
      index = generateFractionalIndex(index, null);
      return [
        shown,
        {
          id: shown,
          index,
          display: !kept.has(shown),
          ...(width ? { width } : {}),
        },
      ] as const;
    });
  });
  return {
    type: 'database_view',
    parentId: database.id,
    layout: 'table',
    name: 'Imported table',
    index: 'a0',
    fields: Object.fromEntries(entries),
    manualSort: true,
    manualRowOrder: database.records ?? [],
    ...(database.widths?.[0] ? { nameWidth: database.widths[0] } : {}),
  };
}

/**
 * Everything the plan could not settle, in one list. The report prints it
 * and the nodes carry it, so the two are read from here and cannot drift: a
 * reservation the report names and the page does not is one nobody looking
 * at the page will ever find.
 */
export function planDifferences(plan: PlanSummary): PlanDifference[] {
  return [
    ...(plan.calloutDifferences ?? []).map(({ path, code }) => ({
      code,
      source: { path },
      message: 'Unsupported Callout decoration or structure; content retained.',
    })),
    ...(plan.unassignedExportAttachments
      ? [
          {
            code: 'export-attachment-unassigned',
            count: plan.unassignedExportAttachments,
            message:
              'Export uploads without a supported imported attachment reference were not assigned to a guessed owner. Their bytes remain in the source ZIP; review unreferenced uploads and unsupported file-property references.',
          },
        ]
      : []),
    ...(plan.sourceConflicts ?? []).map(({ id, reason, paths }) => ({
      code: 'source-' + reason,
      source: { path: paths[0]! },
      setting: id,
      message: 'Conflicting source evidence is held: ' + paths.join(', '),
    })),
    ...(plan.sourceVersions ?? []).map(
      ({ path, unused, unusedRows, unusedColumns }) => ({
        code: 'source-preferred-used',
        source: { path },
        ...(unusedRows && { count: unusedRows }),
        message:
          'The exports of this page differ. The preferred one is used' +
          (unusedRows
            ? '; rows listed only in the others were left out of the table: ' +
              unusedRows
            : '') +
          (unusedColumns?.length
            ? '; columns only in the others were left out of the table: ' +
              unusedColumns.join(', ')
            : '') +
          '. Not used: ' +
          unused.join(', '),
      })
    ),
    ...(plan.sourceTables ?? []).flatMap(
      ({ path, columns, changed, added, unplaced }) => [
        ...(columns.length || changed || added
          ? [
              {
                code: 'source-rows-joined',
                source: { path },
                setting: columns.join(', '),
                message: `Rows added from another export: ${added}. Values replaced by later ones: ${changed}.`,
              },
            ]
          : []),
        ...(unplaced
          ? [
              {
                code: 'source-rows-unmatched',
                count: unplaced,
                source: { path },
                message:
                  'These rows of another export fit more than one row here. Values only they hold are not imported.',
              },
            ]
          : []),
      ]
    ),
    ...plan.unresolvedParents.map((path) => ({
      code: 'parent-unresolved',
      source: { path },
    })),
    ...plan.ambiguousFolderParents.map((path) => ({
      code: 'folder-parent-ambiguous',
      source: { path },
    })),
    ...plan.rowBodyDifferences.map(({ code, path, databasePath, reason }) => ({
      code,
      source: { path },
      ...(databasePath && { setting: databasePath }),
      ...(reason && { reason }),
    })),
    ...(plan.rowsWithoutBody ?? []).map(({ path, name, rows }) => ({
      code: 'row-body-not-exported',
      count: rows.length,
      source: { path },
      setting: name,
      rows,
      message:
        'The export has no page for these rows. Their values are imported and their text is not.',
    })),
    ...(plan.rowsWithUndecidedBody ?? []).map(
      ({ path, name, rows, pages }) => ({
        code: 'row-body-undecided',
        count: rows.length,
        source: { path },
        setting: name,
        rows,
        message:
          `Pages in the export that may be the text of these rows: ${pages}. The export does not say which is which, so none was joined. Each was added as a row of its own or kept apart as a page.` +
          (rows.length > pages
            ? ` At least ${rows.length - pages} of the rows have no page.`
            : ''),
      })
    ),
    ...(plan.looseRowPages ?? []).map(({ path, databasePath, reason }) => ({
      code: 'row-page-kept-as-page',
      source: { path },
      ...(databasePath && { setting: databasePath }),
      reason,
      message: looseRowMessages[reason],
    })),
    ...(plan.addedRowPages ?? []).map(
      ({ path, databasePath, reason, markedBy }) => ({
        code: 'row-page-added-as-row',
        source: { path },
        setting: databasePath,
        reason,
        message:
          looseRowMessages[reason] +
          ' It was added as a row of its own, so the database may hold that row twice.' +
          (markedBy ? ` The column "${markedBy}" is ticked on it.` : ''),
      })
    ),
    ...plan.fieldFallbacks.map(({ path, name }) => ({
      code: 'zip-field-kept-as-text',
      source: { path },
      setting: name,
    })),
    ...(plan.columnsNotExported ?? []).map(({ path, name, type, rows }) => ({
      code: 'zip-column-not-exported',
      ...(rows && { count: rows }),
      source: { path },
      setting: name,
      reason: 'Notion calls this column ' + type,
      message:
        'The table in the export does not have this column, so its values are not imported.',
    })),
    ...plan.fieldsTypedFromApi.map(({ path, name, type, unreadableRows }) => ({
      code: unreadableRows ? 'zip-field-typed-partly' : 'zip-field-typed',
      source: { path },
      setting: name,
      reason:
        'Notion calls this column ' +
        type +
        (unreadableRows
          ? '; ' +
            unreadableRows +
            (type === 'relation'
              ? ' cells name rows it could not be made to point at, which are' +
                ' listed in relationsWithheld and are in no record'
              : ' cells it cannot hold are kept as text beside it')
          : ''),
    })),
    ...relationDifferences(
      plan.relationsWithheld.filter(
        ({ database, rollup }) => !database || rollup
      )
    ),
    ...plan.oversizedFiles.map(({ path }) => ({
      code: 'oversized-attachment',
      source: { path },
    })),
    ...plan.largeDocuments
      .filter(({ status }) => status === 'blocked')
      .map(({ path }) => ({
        code: 'blocked-document',
        source: { path },
      })),
    ...plan.nestingFailures.map(({ path, message }) => ({
      code: 'blocked-document-nesting',
      source: { path },
      message,
    })),
    ...(plan.linkedDatabaseDifferences ?? []).map(({ code, path }) => ({
      code,
      source: { path },
    })),
    ...(plan.emptyDatabaseViews ?? []).map(({ path, name, candidates }) => ({
      code: 'linked-db-empty-unresolved',
      source: { path },
      setting: name,
      message:
        'The embedded database showed no rows, so only its headings were kept.' +
        (candidates.length
          ? ' It may have shown: ' +
            candidates
              .map((database) => `${database.name} (${database.path})`)
              .join(', ')
          : ''),
    })),
    ...(plan.databaseEmbedDifferences ?? []).map(({ code, path, setting }) => ({
      code,
      source: { path },
      setting,
      message: databaseEmbedMessages[code],
    })),
    ...plan.warnings.map((message) => ({ code: 'zip-warning', message })),
  ];
}

/**
 * Writes each reservation onto the node it is about. A warning with no path
 * belongs to the run rather than to any one node, and a path that named no
 * node - a row body, say, that was folded into the record above it - has
 * nowhere to go; both stay in the report alone.
 */
export function recordReservations(db: DatabaseSync, plan: PlanSummary) {
  const held = new Map<string, Set<string>>();
  for (const { code, source } of planDifferences(plan)) {
    if (!source) continue;
    const codes = held.get(source.path) ?? new Set<string>();
    codes.add(code);
    held.set(source.path, codes);
  }

  const read = db.prepare('SELECT attrs FROM nodes WHERE path=?');
  const write = db.prepare('UPDATE nodes SET attrs=? WHERE path=?');
  let written = 0;
  for (const [path, codes] of held) {
    const row = read.get(path) as { attrs: string } | undefined;
    if (!row) continue;
    const attrs = JSON.parse(row.attrs) as NodeAttributes;
    const planned = {
      ...attrs,
      metadata: {
        ...attrs.metadata,
        [IMPORT_RESERVATION]: [...codes].sort().join(' '),
      },
    } as NodeAttributes;
    write.run(JSON.stringify(planned), path);
    written++;
  }
  return written;
}

export async function buildPlan(
  db: DatabaseSync,
  archive: ReadonlyMap<string, ArchiveFile>,
  rootName: string,
  maxFileBytes?: number,
  notionParents?: ReadonlyMap<string, NotionParent>,
  pairRowsByTitle = false,
  notionRows?: RowsFile,
  sourceUnion?: SourceUnion,
  timeZone?: string,
  /** Values the export has no columns for, as they were read from Notion. */
  values?: NotionValues
): Promise<PlanSummary> {
  const dom = new JSDOM('');
  const placed = placeDataSources(
    [...archive.keys()].filter((path) => /\.csv$/i.test(path)),
    notionRows,
    notionParents
  );
  try {
    return await planWithDocument(
      db,
      dom.window.document,
      archive,
      rootName,
      maxFileBytes,
      placed.notionParents,
      pairRowsByTitle,
      placed.notionRows,
      sourceUnion,
      timeZone,
      values
    );
  } finally {
    dom.window.close();
  }
}

/** The app's emoji by their code points, read once from its own list. */
const emojiSkins = (() => {
  let skins: Map<string, string> | undefined;
  return () => {
    if (skins) return skins;
    const db = new DatabaseSync(
      fileURLToPath(
        new URL('../../assets/emojis/emojis.min.db', import.meta.url)
      ),
      { readOnly: true }
    );
    try {
      skins = new Map(
        db
          .prepare('SELECT skins FROM emojis')
          .all()
          .flatMap(
            (row) =>
              JSON.parse(String(row.skins)) as { id: string; unified: string }[]
          )
          .map(({ id, unified }) => [unified, id])
      );
    } finally {
      db.close();
    }
    return skins;
  };
})();

async function planWithDocument(
  db: DatabaseSync,
  document: Document,
  archive: ReadonlyMap<string, ArchiveFile>,
  rootName: string,
  maxFileBytes?: number,
  notionParents?: ReadonlyMap<string, NotionParent>,
  pairRowsByTitle = false,
  notionRows?: RowsFile,
  sourceUnion?: SourceUnion,
  timeZone?: string,
  /** Values the export has no columns for, as they were read from Notion. */
  values?: NotionValues
): Promise<PlanSummary> {
  const rootId = generateId(IdType.Page);
  const warnings = new Set([
    'Typed fields use evidence from confirmed HTML rows. Other fields retain text. The imported table keeps the exported column and row order.',
  ]);
  const totals: PlanSummary = {
    rootId,
    ...(sourceUnion && {
      sourceConflicts: sourceUnion.conflicts,
      sourceAliases: sourceUnion.aliases.size,
      sourceVersions: sourceUnion.versions,
      sourceTables: sourceUnion.representatives.flatMap((path) => {
        const table = sourceUnion.tables.get(path);
        if (!table) return [];
        const { columns, changed, added, unplaced } = table;
        return [{ path, columns, changed, added, unplaced }];
      }),
    }),
    archiveEntries: archive.size,
    pages: 0,
    databases: 0,
    records: 0,
    tableViews: 0,
    linkedDatabaseViews: 0,
    wholeDatabaseViews: 0,
    restoredViews: 0,
    linkedDatabaseDifferences: [],
    linkedDatabaseOwners: [],
    attachments: 0,
    attachmentBytes: 0,
    rewrittenLinks: 0,
    largeDocuments: [],
    oversizedFiles: [],
    deepestNesting: null,
    nestingFailures: [],
    blockedDocuments: 0,
    warnings: [],
    fieldFallbacks: [],
    fieldsTypedFromApi: [],
    relationsWithheld: [],
    relationsWithheldCount: 0,
    timeZone: {
      zone:
        timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
      fromRun: timeZone !== undefined,
    },
    rowBodyDifferences: [],
    ambiguousFolderParents: [],
    unresolvedParents: [],
    notionApiParents: 0,
    notionApiDatabaseParents: 0,
    notionApiHiddenParents: 0,
    rowChildrenShown: 0,
    rowPropertyFiles: 0,
    notionStandInParents: 0,
    unclaimedRowPages: 0,
    rowValuePages: 0,
    titlePairedRows: 0,
    notionBoundRows: 0,
  };
  const items = new Map<string, Item>();
  const aliases = new Map<string, Item>();
  const excluded = (path: string) =>
    sourceUnion?.aliases.has(path) || sourceUnion?.held.has(path);
  const addSourceAliases = () => {
    for (const [from, to] of sourceUnion?.aliases ?? []) {
      const item = items.get(to) ?? aliases.get(to);
      if (item) aliases.set(from, item);
    }
  };
  const childPaths = new Map<string, string[]>();
  const explicitAttachments = new Set<string>(sourceUnion?.attachments);
  const blockLinks: { path: string; href: string }[] = [];
  const oversizedPaths = new Set<string>();

  const nestingFailures = new Map<
    string,
    PlanSummary['nestingFailures'][number]
  >();
  function recordNestingFailure(error: unknown, path: string) {
    const failure = notionNestingError(error, path);
    if (!failure) throw error;
    nestingFailures.set(path, {
      path,
      depth: failure.depth,
      message: failure.message,
    });
  }

  for (const path of archive.keys())
    if (isExportAttachment(path)) explicitAttachments.add(path);
  for (const [path, entry] of archive) {
    if (
      excluded(path) ||
      isExportAttachment(path) ||
      !/\.(?:html?|md)$/i.test(path)
    )
      continue;
    const text = await documentText(entry);
    for (const href of readBlockLinks(text)) blockLinks.push({ path, href });
    try {
      const source = notionTemplate(document, path, text);
      for (const target of scanNotionAttachments(document, path, source))
        if (sameArchiveSource(archive, path, target))
          explicitAttachments.add(target);
      const {
        title,
        titleLink,
        icon,
        fragment,
        row,
        properties,
        ambiguousPropertyTypes,
        tableOfContents,
      } = parseNotionDocument(document, path, source);
      if (tableOfContents) warnings.add(tableOfContentsWarning);
      // Another export of the row may list properties this one left out.
      for (const [name, property] of sourceUnion?.properties.get(path) ?? [])
        if (!properties.has(name)) properties.set(name, property);
      const children = readNotionChildPaths(fragment, path);
      if (children.length)
        childPaths.set(
          path,
          children.filter((child) => sameArchiveSource(archive, path, child))
        );
      items.set(path, {
        id: '',
        path,
        name: title,
        kind: 'page',
        html: path,
        row,
        hasContent: hasContent(fragment),
        ...(titleLink && { titleLink }),
        ...(icon && { icon }),
        ...(properties.size && { properties }),
        ...(ambiguousPropertyTypes.size && { ambiguousPropertyTypes }),
        collections: readCollections(fragment, path),
        embeds: readDatabaseEmbeds(fragment, path),
      });
    } catch (error) {
      recordNestingFailure(error, path);
      // Keep the source path for links and hierarchy diagnostics.
      items.set(path, {
        id: '',
        path,
        name: cleanName(path),
        kind: 'page',
        html: path,
      });
    }
  }
  for (const path of explicitAttachments) {
    items.delete(path);
    nestingFailures.delete(path);
  }

  const byStem = new Map<string, Item | null>();
  const bodiesByNotionId = new Map<string, Item | null>();
  for (const item of items.values()) {
    const itemStem = stem(item.path);
    byStem.set(itemStem, byStem.has(itemStem) ? null : item);
    const id = notionId(itemStem);
    if (id) bodiesByNotionId.set(id, bodiesByNotionId.has(id) ? null : item);
  }

  addSourceAliases();
  for (const [path, item] of aliases) {
    if (!/\.(?:html?|md)$/i.test(path)) continue;
    const full = stem(path);
    byStem.set(
      full,
      byStem.has(full) && byStem.get(full) !== item ? null : item
    );
  }
  const pageNamed = (path: string) =>
    byStem.has(stem(path))
      ? byStem.get(stem(path))
      : byStem.get(notionCsvFolderStem(path));
  // The page of a database and its table can have different names.
  const pagesById = databasePagesById(
    [...archive.keys()].filter(
      (path) =>
        /\.csv$/i.test(path) &&
        !excluded(path) &&
        !explicitAttachments.has(path)
    ),
    pageNamed,
    (id) => bodiesByNotionId.get(id)
  );
  const csvTables: CsvTable<Item>[] = [];
  for (const [path, entry] of archive) {
    if (
      excluded(path) ||
      !/\.csv$/i.test(path) ||
      explicitAttachments.has(path)
    )
      continue;
    const main = path.replace(/_all\.csv$/i, '.csv');
    if (
      !sourceUnion &&
      main !== path &&
      archive.has(main) &&
      !explicitAttachments.has(main)
    )
      continue;
    const localCompanion = pageNamed(path);
    const companion =
      localCompanion === undefined ? pagesById.get(path) : localCompanion;
    const database: Item = companion ?? {
      id: '',
      path,
      name:
        sourceUnion?.tables.get(path)?.name ??
        // Without an ID, _all may be a part of the name.
        cleanName(sourceUnion || archiveDatabaseId(path) ? main : path),
      kind: 'database',
    };
    database.kind = 'database';
    items.set(database.path, database);
    aliases.set(path, database);
    const all = path.replace(/\.csv$/i, '_all.csv');
    const rows = (
      sourceUnion?.tables.get(path)?.rows ??
      wholeNotionTable(
        parseNotionCsv(await documentText(entry)),
        archive.has(all) && !explicitAttachments.has(all)
          ? parseNotionCsv(await documentText(archive.get(all)!))
          : undefined
      )
    ).map((values) => ({ values }));
    csvTables.push({ path, database, rows });
  }

  addSourceAliases();

  const referenceId = (base: string, href: string) => {
    const path = localPath(base, href);
    return (path ? archiveSourceId(path) : undefined) ?? linkedNotionId(href);
  };
  function resolveBodyReference(source: string, href: string) {
    const path = localPath(source, href);
    const local =
      path && sameArchiveSource(archive, source, path)
        ? (items.get(path) ?? aliases.get(path))
        : undefined;
    if (local) return local;
    const id =
      /^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(href)
        ? notionId(href)
        : referenceId(source, href);
    return id ? bodiesByNotionId.get(id) : undefined;
  }

  const csvById = new Map<string, CsvTable<Item> | null>();
  const idsByPath = new Map<string, string>();
  for (const table of csvTables) {
    const id =
      archiveDatabaseId(table.path) ?? archiveDatabaseId(table.database.path);
    if (!id) continue;
    csvById.set(id, csvById.has(id) ? null : table);
    idsByPath.set(table.database.path, id);
  }
  const harvestedOwners = new Map<string, string | null>();
  for (const [owner, source] of Object.entries(notionRows?.databases ?? {})) {
    // Its columns were asked for, its rows never were: it owns nothing here.
    if (source.schemaOnly) continue;
    for (const { id } of source.rows) {
      const existing = harvestedOwners.get(id);
      harvestedOwners.set(
        id,
        existing === undefined || existing === owner ? owner : null
      );
    }
  }
  const harvestedDatabaseOwners = new Map<string, Item | null>();
  for (const [id, owner] of harvestedOwners) {
    const parent = notionParents?.get(id);
    const table = owner ? csvById.get(owner) : null;
    if (
      table === null ||
      (table &&
        parent &&
        (parent.kind !== 'database' || parent.parent !== owner))
    )
      harvestedDatabaseOwners.set(id, null);
    else if (table) harvestedDatabaseOwners.set(id, table.database);
  }
  for (const [id, parent] of notionParents ?? []) {
    if (
      parent.kind !== 'database' ||
      !parent.parent ||
      harvestedDatabaseOwners.has(id)
    )
      continue;
    const table = csvById.get(parent.parent);
    if (table !== undefined)
      harvestedDatabaseOwners.set(id, table?.database ?? null);
  }
  const unnamedFolders = unnamedRowFolders(
    items,
    csvTables,
    aliases,
    (database, page) => {
      const id = notionId(stem(page.path)) ?? '';
      const owner = harvestedDatabaseOwners.get(id);
      const parent = notionParents?.get(id);
      return owner === undefined ? !parent : owner === database;
    }
  );
  for (const [path, database] of unnamedFolders) aliases.set(path, database);
  const rowOwners = rowFolderOwners(csvTables, aliases);
  // The page of a row shows its values. The export leaves them out where the
  // row has none, so only the folder tells that this is the page of a row.
  const withoutValues = new Set<Item>();
  const pageFolders = new Set<string>();
  for (const item of items.values())
    if (item.kind === 'page')
      for (const name of [stem(item.path), shortStem(item.path)])
        pageFolders.add(name);
  for (const item of items.values()) {
    if (item.kind !== 'page' || item.row || !item.html) continue;
    if (pageFolders.has(dir(item.path).slice(0, -1))) continue;
    const id = notionId(stem(item.path));
    const known = id ? notionParents?.get(id) : undefined;
    if (known && known.kind !== 'database') continue;
    if (!rowOwners.byFolder(item).size) continue;
    item.row = true;
    if (!known) withoutValues.add(item);
  }
  const {
    paired: byValues,
    loose: withoutRow,
    added: addedRows,
  } = pairRowsByValues(
    csvTables,
    items.values(),
    rowOwners,
    notionParents,
    notionRows
  );
  // A link to a page looks like the page being there. Where the folder and the
  // values say the page is a row, it is only a link.
  for (const [source, children] of childPaths)
    childPaths.set(
      source,
      children.filter((path) => {
        const child = items.get(path);
        if (!child || !byValues.has(child)) return true;
        return (
          !notionParents?.has(notionId(stem(path)) ?? '') &&
          pageFolders.has(dir(path).slice(0, -1))
        );
      })
    );
  const boundByDb = new Map<
    string,
    ReturnType<typeof bindRows<CollectionRow>>
  >();
  // Bodies placed on a row the export does not single out. They are placed
  // all the same, and named here so that afterwards they can be found
  // again without reading the whole archive a second time.
  const weaklyPaired: RowBodyDifference[] = [];
  function resolveApiRow(body: Item, difference: RowBodyDifference) {
    const id = notionId(stem(body.path));
    if (!id || bodiesByNotionId.get(id) !== body) return;
    const parent = notionParents?.get(id);
    const archiveOwner = difference.databasePath
      ? idsByPath.get(difference.databasePath)
      : undefined;
    if (
      parent &&
      (parent.kind !== 'database' ||
        (archiveOwner && archiveOwner !== parent.parent))
    )
      return null;
    const owner =
      archiveOwner ?? (parent ? parent.parent : harvestedOwners.get(id));
    if (!owner) return;
    const source = notionRows?.databases[owner];
    const table = csvById.get(owner);
    // No answer rather than a refusal: the rows of this database were never
    // asked for, so there is nothing here to disagree with the export.
    if (!source || source.schemaOnly) return;
    if (
      !table ||
      (difference.databasePath &&
        difference.databasePath !== table.database.path)
    )
      return null;
    let pairing = boundByDb.get(owner);
    if (!pairing) {
      // What the values settle leaves fewer rows that read the same.
      const taken = new Set<CollectionRow>();
      const settledIds = new Set<string>();
      for (const [page, claim] of byValues) {
        if (claim.table !== table) continue;
        taken.add(claim.row);
        settledIds.add(notionId(stem(page.path)) ?? '');
      }
      pairing = bindRows(
        source.rows.filter((row) => !settledIds.has(row.id)),
        table.rows.slice(1).filter((row) => !taken.has(row)),
        table.rows[0]?.values ?? [],
        new Set(
          Object.entries(source.fields)
            .filter(
              ([, field]) =>
                field.type === 'created_time' ||
                field.type === 'last_edited_time'
            )
            .map(([name]) => name)
        )
      );
      boundByDb.set(owner, pairing);
    }
    const row = pairing.bound.get(id);
    if (!row) return null;
    const settled = pairing.settled.get(id);
    if (settled === 'order')
      weaklyPaired.push({
        code: 'row-body-row-chosen-by-order',
        path: body.path,
        databasePath: table.database.path,
      });
    return { row, table };
  }
  const claimedByValues = new Set<string>();
  function resolveHeldRow(body: Item, difference: RowBodyDifference) {
    const claim = byValues.get(body);
    // Only where nothing in the archive speaks for another place.
    if (
      claim &&
      (difference.reason === 'never-seen' ||
        ((difference.reason === 'no-row-matched' ||
          difference.reason === 'several-rows-matched') &&
          difference.databasePath === claim.table.database.path))
    ) {
      claimedByValues.add(body.path);
      return claim;
    }
    return notionRows && resolveApiRow(body, difference);
  }
  // Gather and resolve every body claim before changing any item to a record.
  const folders = folderIndex(items, csvTables, aliases);
  const { bodies, references, differences, titled, notionBound } =
    selectRowBodies(
      items,
      csvTables,
      childPaths,
      resolveBodyReference,
      folders,
      {
        pairByTitle: pairRowsByTitle,
        pathAliases: aliases,
        resolveApiRow: resolveHeldRow,
      }
    );
  const assignedBodyPaths = new Set(
    [...bodies.values()].map(({ path }) => path)
  );
  totals.rowBodyDifferences = [
    ...differences,
    // Only where the body went on to become a record. A claim the run
    // dropped is already named among the differences above.
    ...weaklyPaired.filter(({ path }) => assignedBodyPaths.has(path)),
  ];
  for (const [body, { table, row }] of addedRows) {
    if (bodies.get(row) !== body) continue;
    table.rows.push(row);
    totals.rowsAddedFromPages = (totals.rowsAddedFromPages ?? 0) + 1;
  }
  let valuePaired = 0;
  for (const difference of claimedByValues)
    if (assignedBodyPaths.has(difference)) valuePaired++;
  totals.valuePairedRows = valuePaired;
  totals.notionBoundRows = notionBound - valuePaired;
  const orderedBodies = totals.rowBodyDifferences.filter(
    ({ code }) => code === 'row-body-row-chosen-by-order'
  ).length;
  if (orderedBodies)
    warnings.add(
      `Assigned ${orderedBodies} row bodies to compatible, non-unique CSV rows. The difference report identifies assignments that may belong to another row.`
    );
  totals.titlePairedRows = titled;
  if (titled)
    warnings.add(
      `Paired ${titled} row bodies to a row by title alone, as the run allows.`
    );
  const heldBodies = new Set(differences.map(({ path }) => path));
  const unconfirmedOwners = differences.filter(
    ({ code }) => code === 'row-body-owner-unconfirmed'
  ).length;
  const unconfirmedRows = differences.length - unconfirmedOwners;
  if (unconfirmedOwners)
    warnings.add(
      `Retained ${unconfirmedOwners} separate row bodies whose owning database was unclear.`
    );
  if (unconfirmedRows)
    warnings.add(
      `Retained ${unconfirmedRows} separate row bodies whose exact CSV row was unclear.`
    );

  let unpairedCsvRows = 0;
  function attachRows(
    database: Item,
    rows: Collection['rows'],
    csvPath?: string
  ) {
    database.columns = rows[0]?.values ?? [];
    database.kind = 'database';
    database.records = [];
    for (const [index, row] of rows.slice(1).entries()) {
      const matched = bodies.get(row);
      const item: Item = matched ?? {
        id: '',
        path: database.path + '#row-' + index,
        kind: 'record',
        name:
          row.values[0] ||
          items.get(references.get(row) ?? '')?.name ||
          'Untitled',
        linkedBody: references.get(row),
      };
      if (csvPath && !matched) unpairedCsvRows++;
      item.kind = 'record';
      item.name = row.values[0] || item.name;
      item.parent = database.path;
      item.values = row.values;
      items.set(item.path, item);
      database.records.push(item.path);
    }
  }

  for (const { path, database, rows } of csvTables)
    attachRows(database, rows, path);
  totals.rowsWithoutPage = unpairedCsvRows;
  if (unpairedCsvRows)
    warnings.add(
      `Kept ${unpairedCsvRows} CSV ${unpairedCsvRows === 1 ? 'row' : 'rows'} without paired body pages. These rows lacked a matching body or unambiguous ownership evidence.`
    );
  const { missing, undecided } = rowsWithoutBody(
    csvTables,
    items,
    rowOwners,
    new Map(differences.map(({ path, databasePath }) => [path, databasePath])),
    (row) => bodies.has(row) || references.has(row)
  );
  if (missing.length) totals.rowsWithoutBody = missing;
  if (undecided.length) totals.rowsWithUndecidedBody = undecided;

  // Notion exports a linked view of a database as another table of its own
  // rows. Every row of such a table is a page that already belongs to that
  // database, so the archive itself says which database the table shows.
  // Restore a saved projection when its rows and columns can be proven to
  // belong to the same source database.
  const projectedViews = new Map<
    string,
    {
      id: string;
      name: string;
      widths: Collection['widths'];
      projection: LinkedDatabaseProjection;
    }
  >();
  const embeddedViews = new Map<
    string,
    { id: string; name: string; sorts: Parameters<typeof savedSorts>[0] }
  >();
  const viewsByDatabase = new Map<string, string[]>();
  let partialViews = 0;
  let mixedViews = 0;
  let differentColumnViews = 0;
  let spreadTables = 0;
  let heldBackTables = 0;
  const archiveDbById = new Map(
    [...csvById].map(([id, table]) => [id, table?.database ?? null])
  );
  const knownDatabases = new Set(csvTables.map(({ database }) => database));
  const ownStandalone = (item: Item) => {
    const id = notionId(stem(item.path));
    return (
      !!id &&
      (item.collections?.some(
        (table) => table.standalone && (!table.ownerId || table.ownerId === id)
      ) ??
        false)
    );
  };
  const tableItems = [...items.values()].sort(
    (a, b) => Number(ownStandalone(b)) - Number(ownStandalone(a))
  );
  for (const item of tableItems) {
    if (item.kind === 'database') continue;
    for (const table of item.collections ?? []) {
      // A page that is nothing but one table is the database's own page, so
      // it becomes that database rather than a view of another one.
      const standalone =
        table.standalone && item.kind === 'page' && !heldBodies.has(item.path);
      const linked = matchLinkedDatabase(table, references, items, true);
      const tablePath = item.path + '#inline-db-' + table.index;
      if (linked?.code)
        totals.linkedDatabaseDifferences!.push({
          path: tablePath,
          code: linked.code,
        });
      // Showing a view needs the database the table belongs to, not the
      // identity of every row. Where the rows cannot all be matched, the
      // archive still says which database they are stored under, so show
      // that database whole instead of copying it.
      const declaration = table.ownerId
        ? archiveDbById.get(table.ownerId)
        : undefined;
      const declared = declaration ?? undefined;
      const ownsRows = table.rows.slice(1).some((row) => bodies.has(row));
      const owner = linkedDatabaseOwner(
        table,
        item.path,
        items,
        folders,
        references,
        declared,
        harvestedDatabaseOwners,
        archiveDbById,
        bodiesByNotionId
      );
      let viewed = linked?.database;
      if (
        viewed &&
        (declaration === null ||
          owner.kind !== 'database' ||
          owner.database !== viewed)
      )
        viewed = undefined;
      let whole = false;
      let ownerProjection: LinkedDatabaseProjection | undefined;
      // A view kept as a copy is the outcome people cannot live with: a
      // second database whose cells are links out to the real records. So
      // the database is shown wherever the archive can name it, and what
      // the exported table carried beyond it is reported instead of kept.
      // The one table left as it is holds row bodies of its own, which no
      // other database can show.
      let keepTable = false;
      if (!viewed) {
        const apiSourceIds = table.rows.slice(1).map((row) => {
          if (!row.notionId) return undefined;
          const parent = notionParents?.get(row.notionId);
          return parent?.kind === 'database'
            ? parent.parent
            : harvestedOwners.get(row.notionId);
        });
        const firstApiSource = apiSourceIds[0];
        const missingSource =
          !!owner.missingSourceId ||
          (!!firstApiSource &&
            apiSourceIds.every((id) => id === firstApiSource) &&
            !archiveDbById.has(firstApiSource));
        const headings = table.rows[0]?.values ?? [];
        // A name or the same columns only suggest a view of that database.
        // Where row pages belong to this very table, its rows must be in
        // the database too. Otherwise the pages would lose their values to
        // a database that never had them.
        const showsRowsOf = (db: Item) => {
          const column = headings.indexOf(db.columns?.[0] ?? '');
          const titles = new Set(
            db.records?.map((path) => items.get(path)?.values?.[0]?.trim())
          );
          return (
            column >= 0 &&
            table.rows
              .slice(1)
              .every((row) => titles.has(row.values[column]?.trim()))
          );
        };
        // A linked view is a block with an ID of its own. If Notion has a
        // database with the ID of this block, the block is that database.
        const isMissingDatabase =
          !!table.ownerId &&
          !archiveDbById.has(table.ownerId) &&
          (!!notionRows?.databases[table.ownerId] ||
            notionParents?.get(table.ownerId)?.objectKind === 'database');
        const candidates =
          missingSource || isMissingDatabase || ownStandalone(item)
            ? []
            : [...knownDatabases].filter(
                (db) =>
                  ((table.name && cleanName(db.path) === table.name) ||
                    (headings.length > 0 &&
                      headings.every((column) =>
                        db.columns?.includes(column)
                      ))) &&
                  (!ownsRows || showsRowsOf(db))
              );
        const possibleExisting = candidates.length > 0;
        // Preserve ordinary page content if the archive contains conflicting
        // evidence of an existing database. If the source is missing, restore
        // the data available in the exported table as a new database.
        const linkedEvidence =
          !!linked?.code ||
          declaration !== undefined ||
          owner.kind !== 'untraced' ||
          possibleExisting;
        keepTable =
          declaration === null || (owner.kind !== 'database' && linkedEvidence);
        if (keepTable && table.rows.length < 2)
          (totals.emptyDatabaseViews ??= []).push({
            path: item.path,
            page: item.name,
            name: table.name,
            candidates: candidates.map(({ path, name }) => ({ path, name })),
          });
        totals.linkedDatabaseOwners!.push({
          path: tablePath,
          outcome:
            declaration === null ||
            (possibleExisting && owner.kind === 'untraced')
              ? 'ambiguous'
              : owner.kind === 'untraced' && ownsRows
                ? 'owns-rows'
                : owner.kind,
          rows: owner?.rows ?? table.rows.length - 1,
          traced: owner?.traced ?? 0,
          resolved: owner?.resolved ?? 0,
          ...(owner?.databasePath && { databasePath: owner.databasePath }),
          ...(owner?.spreadPaths && { spreadPaths: owner.spreadPaths }),
          ...(owner?.match && { match: owner.match }),
          ...(owner?.extraColumns && { extraColumns: true }),
          // Why the strict reading refused, for a repair that comes later.
          ...(linked?.code && { code: linked.code }),
        });
        if (owner.kind === 'database' && !keepTable) {
          viewed = owner.database;
          whole = true;
          // The row links identify distinct pages, but a page may still
          // be retained separately when its CSV row is unconfirmed. Only
          // restrict the view when every path became a record of this DB.
          // A table that stopped at the export's own row limit is left
          // whole: the rows on hand are then the rows the
          // export had room for, not the rows the view showed.
          // An empty selection is not a selection: a view restricted to no
          // rows shows nothing at all, which is further from the table than
          // the database whole is.
          const paths = owner.recordPaths;
          if (
            owner.databasePath &&
            paths?.length &&
            paths.length < exportedRowLimit &&
            paths.every((path) => {
              const record = items.get(path);
              return (
                record?.kind === 'record' &&
                record.parent === owner.databasePath
              );
            })
          ) {
            ownerProjection = { recordPaths: paths, restrictRecords: true };
            whole = false;
            totals.restoredViews++;
          }
        } else if (keepTable && owner?.kind === 'spread') spreadTables++;
        else if (keepTable) heldBackTables++;
      }
      const projection = whole
        ? undefined
        : (ownerProjection ?? linked?.projection);
      if (viewed) {
        item.inline ??= new Map();
        item.inlineViews ??= new Set();
        if (projection) {
          const path = tablePath + '#linked-view';
          const views = viewsByDatabase.get(viewed.path) ?? [];
          projectedViews.set(path, {
            id: generateId(IdType.DatabaseView),
            name: table.name || 'Imported view ' + (views.length + 1),
            widths: table.widths,
            projection,
          });
          views.push(path);
          viewsByDatabase.set(viewed.path, views);
          aliases.set(path, viewed);
          item.inline.set(table.index, path);
        } else item.inline.set(table.index, viewed.path);
        item.inlineViews.add(table.index);
        totals.linkedDatabaseViews++;
        if (whole) totals.wholeDatabaseViews++;
        continue;
      }
      if (keepTable) continue;
      if (linked?.code === 'linked-db-row-coverage') partialViews++;
      else if (linked?.code === 'linked-db-row-owners') mixedViews++;
      else if (linked?.code === 'linked-db-columns') differentColumnViews++;
      const database: Item = standalone
        ? item
        : {
            id: '',
            path: tablePath,
            name: table.name || item.name + ' database ' + (table.index + 1),
            kind: 'database',
            parent: item.path,
            html: item.html,
          };
      attachRows(database, table.rows);
      database.widths = table.widths;
      if (table.ownerId) database.sourceId = table.ownerId;
      if (standalone && ownStandalone(item)) {
        const id = notionId(stem(item.path))!;
        archiveDbById.set(id, database);
        knownDatabases.add(database);
      }
      if (database !== item) {
        items.set(database.path, database);
        item.inline ??= new Map();
        item.inline.set(table.index, database.path);
      }
    }
  }
  if (partialViews)
    warnings.add(
      `Copied ${partialViews} embedded ${partialViews === 1 ? 'table' : 'tables'} that did not match the full row set of another database. The exported rows were kept as they are.`
    );
  if (mixedViews)
    warnings.add(
      `Copied ${mixedViews} embedded ${mixedViews === 1 ? 'table' : 'tables'} whose rows could not all be traced to one other database.`
    );
  if (differentColumnViews)
    warnings.add(
      `Copied ${differentColumnViews} embedded ${differentColumnViews === 1 ? 'table' : 'tables'} that showed different columns from the source database.`
    );
  if (totals.wholeDatabaseViews)
    warnings.add(
      `Showed ${totals.wholeDatabaseViews} embedded ${totals.wholeDatabaseViews === 1 ? 'table' : 'tables'} as the whole database the rows are stored under. Any filter, column choice and sort order the view had were not restored.`
    );
  if (totals.restoredViews)
    warnings.add(
      `Showed ${totals.restoredViews} embedded ${totals.restoredViews === 1 ? 'table' : 'tables'} as the rows they listed rather than as their database whole. Every row of each table became a distinct record of that database, but the strict reading of the table refused it. linkedDatabaseOwners gives the reason for each.`
    );
  if (spreadTables)
    warnings.add(
      `Kept ${spreadTables} embedded ${spreadTables === 1 ? 'table' : 'tables'} as ordinary tables without creating duplicate databases, because their row links reached more than one candidate database.`
    );
  if (heldBackTables)
    warnings.add(
      `Kept ${heldBackTables} embedded ${heldBackTables === 1 ? 'table' : 'tables'} as ordinary tables without creating duplicate databases, because the database behind them could not be settled. linkedDatabaseOwners gives the reason for each.`
    );

  if (totals.emptyDatabaseViews)
    warnings.add(
      `Kept only the headings of ${totals.emptyDatabaseViews.length} embedded ${totals.emptyDatabaseViews.length === 1 ? 'database' : 'databases'} that showed no rows, because nothing in the export proves which database it was. emptyDatabaseViews names each one and the databases it may have shown.`
    );

  if (!items.size && !sourceUnion?.conflicts.length)
    throw new Error('No documents found in the archive.');
  const notionPages = new Map<string, Item>();
  const ambiguousFolders = new Set<string>();
  const unusedCopies = new Map(
    sourceUnion?.versions.map(({ path, unused }) => [path, unused])
  );
  for (const item of items.values()) {
    item.id = generateId(
      item.kind === 'page'
        ? IdType.Page
        : item.kind === 'database'
          ? IdType.Database
          : IdType.Record
    );
    const linkId =
      item.html === item.path ? notionId(stem(item.path)) : undefined;
    if (linkId) {
      if (notionPages.has(linkId))
        throw new Error('Duplicate Notion page ID: ' + linkId);
      notionPages.set(linkId, item);
    }
    if (!item.parent) {
      const candidate = exactFolderParent(item.path, folders);
      if (candidate === null) ambiguousFolders.add(item.path);
      else if (candidate?.kind === 'database')
        warnings.add(
          'An unmatched DB row body was retained as a separate page.'
        );
      else if (candidate) item.parent = candidate.path;
    }
  }
  const inside = (item: Item, ancestor: Item) => {
    const seen = new Set<Item>();
    let above: Item | undefined = item;
    while (above && above !== ancestor && !seen.has(above)) {
      seen.add(above);
      above = above.parent ? items.get(above.parent) : undefined;
    }
    return !!above;
  };
  // The copy used may be a page exported alone. Another copy still shows which
  // page it is in, unless that page is now inside this one.
  for (const [path, unused] of unusedCopies) {
    const item = items.get(path);
    if (!item || item.parent || ambiguousFolders.has(path)) continue;
    // Its own folder names a page, which is settled below.
    if (folders.shortened.has(dir(path).slice(0, -1))) continue;
    const candidate = unused
      .map((copy) => exactFolderParent(copy, folders))
      .find((parent) => parent !== undefined);
    if (candidate === null) ambiguousFolders.add(path);
    if (!candidate || candidate.kind === 'database') continue;
    if (!inside(candidate, item)) item.parent = candidate.path;
  }
  const embedded = resolveDatabaseEmbeds(items.values(), archiveDbById);
  const homeParents = placeDatabasesAtHome(
    embedded.resolved,
    items,
    embedded.differences
  );
  // CSV-only databases are also known archive nodes. Ambiguous database
  // IDs must not be used to reconstruct a parent chain.
  const parentNodes = new Map(notionPages);
  for (const [id, table] of csvById) {
    if (
      table &&
      items.get(table.database.path) === table.database &&
      !parentNodes.has(id)
    )
      parentNodes.set(id, table.database);
  }
  for (const item of items.values()) {
    if (item.kind === 'database')
      item.records = item.records?.map((path) => items.get(path)!.id);
  }

  const byPath = new Map([...items, ...aliases]);
  // Keep archive-established parents (including page children of records).
  // Only a subsequent child-link inference may be replaced by harvest.
  const archiveParents = new Set(
    [...items.values()].filter((item) => item.parent).map((item) => item.path)
  );
  const uncertain = restoreNotionChildParents(childPaths, byPath, warnings);
  const harvestedParents = new Map<string, string>();
  // Databases the archive itself shows to be on the page they are under.
  const settledHomes = new Set(
    embedded.resolved.flatMap(({ item, embed, database }) =>
      embed.home && database.parent === item.path ? [database] : []
    )
  );
  const standIns = new Map<string, Item>();
  /**
   * The page that stands in for an ancestor the export left out. One per
   * Notion id, because the same ancestor is usually above many items, and
   * the chain above it is the same whichever item got there first.
   */
  const standInFor = (ancestor: string, name: string, parent?: string) => {
    const path = '#notion-absent-parent/' + ancestor;
    if (!standIns.has(path)) {
      const stand: Item = {
        id: generateId(IdType.Page),
        path,
        name,
        kind: 'page',
        parent,
        standIn: { notionId: ancestor },
      };
      standIns.set(path, stand);
      items.set(path, stand);
    }
    return path;
  };
  // For items the archive could not place, follow harvested Notion parents.
  // Joining a database also decides a row's fields, which the archive owns.
  for (const [notionId, item] of notionParents?.size ? parentNodes : []) {
    // A flat export's link-to-page inference is weaker than harvested ownership.
    // Multi-source folder contradictions were already held by source-union.
    const linked = item.parent;
    if (
      notionParents?.has(notionId) &&
      item.kind !== 'record' &&
      !archiveParents.has(item.path)
    )
      delete item.parent;
    // The folder a database is in may name no item, and the parent found is
    // then the next one up. Notion may know that a row is in between.
    const known = item.parent ? items.get(item.parent) : undefined;
    if (
      item.parent &&
      (item.kind !== 'database' ||
        known?.kind === 'record' ||
        settledHomes.has(item))
    )
      continue;
    // Walk up until the chain reaches something the archive also holds:
    // a container may sit between the two without being exported.
    const seen = new Set([notionId]);
    // Ancestors Notion reports that the export has no file for, innermost
    // first. Hoisting the item over them would flatten a real part of the
    // tree, so each one that Notion gives a name for gets a page of its own.
    const absent: string[] = [];
    let placed = notionParents!.get(notionId);
    if (!known && placed?.kind === 'database')
      totals.notionApiDatabaseParents++;
    let owner;
    for (;;) {
      while (
        placed?.parent &&
        !seen.has(placed.parent) &&
        !parentNodes.has(placed.parent)
      ) {
        absent.push(placed.parent);
        seen.add(placed.parent);
        placed = notionParents!.get(placed.parent);
      }
      const found = placed?.parent ? parentNodes.get(placed.parent) : undefined;
      if (!found) break;
      if (placed!.kind !== 'database' && found.kind !== 'database') {
        owner = found;
        break;
      }
      // A database lists its own rows and views and nothing else, so an item
      // placed under one is in the tree but on no screen. Carry on to the
      // nearest ancestor that can show it, which keeps the shape without
      // hiding the item. A row can show it: see rowChildren below.
      if (!known) totals.notionApiHiddenParents++;
      if (seen.has(placed!.parent!)) break;
      seen.add(placed!.parent!);
      placed = notionParents!.get(placed!.parent!);
    }
    if (owner?.path === item.path || (!owner && placed?.parent !== null)) {
      // Notion did not say enough, so the link is still the best there is.
      item.parent = linked;
      continue;
    }
    if (known && (owner?.kind !== 'record' || inside(owner, item))) continue;
    let under: string | undefined = owner?.path;
    for (let step = absent.length - 1; step >= 0; step--) {
      const ancestor = absent[step]!;
      const metadata = notionParents!.get(ancestor);
      const title =
        metadata?.objectKind === 'block' ? undefined : metadata?.title;
      // Without a name there is nothing to put on the page, and an untitled
      // stand-in would say less than the item's own place in the list.
      if (title) under = standInFor(ancestor, title, under);
    }
    if (under) harvestedParents.set(item.path, under);
  }
  const harvestedCycles = cyclicPaths(
    harvestedParents.keys(),
    (path) => harvestedParents.get(path) ?? items.get(path)?.parent
  );
  for (const [child, parent] of harvestedParents) {
    if (harvestedCycles.has(child)) {
      if (!items.get(child)!.parent) uncertain.add(child);
      warnings.add('Circular Notion API parent relationships were ignored.');
    } else {
      items.get(child)!.parent = parent;
      totals.notionApiParents++;
    }
  }
  // A rejected cyclic relationship can leave a proposed placeholder with
  // no exported child. Only keep placeholders used by accepted placements.
  const usedStandIns = new Set<string>();
  for (const item of items.values()) {
    if (item.standIn) continue;
    let parent = item.parent;
    while (parent && standIns.has(parent) && !usedStandIns.has(parent)) {
      usedStandIns.add(parent);
      parent = standIns.get(parent)!.parent;
    }
  }
  for (const path of standIns.keys())
    if (!usedStandIns.has(path)) items.delete(path);
  totals.notionStandInParents = usedStandIns.size;
  if (totals.notionStandInParents)
    warnings.add(
      'Named ancestors omitted from the export were recreated as placeholder pages without their original contents.'
    );
  const linked = new Map<string, Set<string>>();
  for (const [source, targets] of childPaths) {
    if (!items.has(source)) continue;
    for (const path of targets) {
      const target = byPath.get(path)?.path ?? path;
      const parents = linked.get(target) ?? new Set<string>();
      parents.add(source);
      linked.set(target, parents);
    }
  }
  const proposed = new Map<string, string>();
  // Only use the immediate folder as a fallback. Never bypass an
  // unmatched database or override a rejected child link.
  const folderOwner = (item: Item, copies: readonly string[]) => {
    if (item.parent || heldBodies.has(item.path)) return;
    const folder = copies
      .map((path) => dir(path).slice(0, -1))
      .find((path) => folders.exact.has(path) || folders.shortened.has(path));
    if (!folder || folders.exact.has(folder)) return;
    const owner = folders.shortened.get(folder);
    if (!owner || owner.kind === 'database') return;
    // A record may also contain a link-to-page block. Require agreement.
    const sources = linked.get(item.path);
    if (sources && (sources.size !== 1 || !sources.has(owner.path))) return;
    return owner;
  };
  for (const item of items.values()) {
    const owner = folderOwner(item, [item.path]);
    if (owner) proposed.set(item.path, owner.path);
  }
  const cycles = cyclicPaths(
    proposed.keys(),
    (path) => items.get(path)?.parent ?? proposed.get(path)
  );
  for (const [child, parent] of proposed) {
    if (cycles.has(child)) {
      uncertain.add(child);
      warnings.add('Skipped a cyclic Notion folder relationship.');
    } else items.get(child)!.parent = parent;
  }
  // Where the copy used was exported alone, ask the copies not used.
  for (const [path, unused] of unusedCopies) {
    const item = items.get(path);
    if (!item || cycles.has(path)) continue;
    const owner = folderOwner(item, unused);
    if (owner && !inside(owner, item)) item.parent = owner.path;
  }
  // A row page without a row would be listed among the pages around its
  // database. Where it holds the text of a row, it is added as one more row
  // and marked: a row that is there twice can be found and joined by hand,
  // and a text that is somewhere else is taken for lost. Any other is kept on
  // a page of its own beside the database, which says what the pages on it
  // are.
  const addedRowPages: AddedRowPage[] = [];
  const added: [database: Item, row: Item][] = [];
  const itemsById = new Map([...items.values()].map((item) => [item.id, item]));
  const fitsRowWithoutPage = (database: Item, page: Item) =>
    database.records?.some((id) => {
      const row = itemsById.get(id);
      return (
        !!row &&
        !row.html &&
        !row.linkedBody &&
        mayBeRow(page, database.columns ?? [], row.values ?? [])
      );
    }) ?? false;
  const looseRowPages: LooseRowPage[] = [];
  const templates: ImportedTemplate[] = [];
  // The end of the path keeps the ID of the database from being read as the
  // one these pages were made from.
  const madePage = (
    path: string,
    name: string,
    parent: string,
    text: string
  ) => {
    if (!items.has(path))
      items.set(path, {
        id: generateId(IdType.Page),
        path,
        name,
        kind: 'page',
        parent,
        standIn: { text },
      });
    return path;
  };
  for (const item of [...items.values()]) {
    if (!item.row || item.kind !== 'page') continue;
    const { table, reason: why } = withoutRow.get(item) ?? {
      reason: 'no-row' as const,
    };
    const reason =
      withoutValues.has(item) && (why === 'likely-template' || why === 'no-row')
        ? 'no-values'
        : why;
    const database = table?.database;
    let notAdded: NotAddedReason | undefined;
    if (database && ROW_TEXT_REASONS.has(reason)) {
      if (!item.hasContent) notAdded = 'empty';
      else if (inside(database, item) || !fitsRowWithoutPage(database, item))
        notAdded = 'fits-no-row';
      else {
        item.kind = 'record';
        item.id = generateId(IdType.Record);
        item.parent = database.path;
        item.possibleDuplicate = true;
        item.values = rowFromPage(item, database.columns ?? []).values;
        added.push([database, item]);
        addedRowPages.push({
          path: item.path,
          databasePath: database.path,
          reason,
        });
        continue;
      }
    }
    looseRowPages.push({
      path: item.path,
      ...(database && { databasePath: database.path }),
      reason,
      ...(notAdded && { notAdded }),
    });
    const beside = database?.parent ? items.get(database.parent) : undefined;
    if (!database || !beside || inside(beside, item)) continue;
    if (reason !== 'template') {
      item.parent = madePage(
        '#pages-without-row/' + database.path + '#',
        database.name + ' の行と結び付かなかったページ',
        beside.path,
        'このページは移行時に作られたものです。下にあるのは、データベースの行の本文かテンプレートと思われるページです。どの行のものかを書き出しから決められませんでした。'
      );
      continue;
    }
    // One page for all databases of the same parent. A page of that name in
    // the export is another one, and is left alone.
    item.parent = madePage(
      '#templates/' + database.path + '#',
      database.name,
      madePage(
        '#templates-of/' + beside.path + '#',
        'templates',
        beside.path,
        'このページは移行時に作られたものです。このページと同じ階層にあるデータベースのテンプレートを、データベースごとに置いています。'
      ),
      'このページは移行時に作られたものです。下にあるのは、同じ名前のデータベースのテンプレートです。'
    );
    const id = notionId(stem(item.path))!;
    const notionDatabaseId = notionParents!.get(id)!.parent!;
    item.metadata = {
      [NOTION_TEMPLATE_OF]: notionDatabaseId,
      [TEMPLATE_OF]: database.id,
    };
    templates.push({
      path: item.path,
      id: item.id,
      notionId: id,
      databasePath: database.path,
      databaseId: database.id,
      notionDatabaseId,
    });
  }
  if (templates.length) totals.templates = templates;
  for (const [database, row] of added) (database.records ??= []).push(row.id);
  totals.looseRowPages = looseRowPages.sort((a, b) =>
    a.path.localeCompare(b.path)
  );
  if (addedRowPages.length)
    totals.addedRowPages = addedRowPages.sort((a, b) =>
      a.path.localeCompare(b.path)
    );
  for (const item of items.values())
    if (item.row && item.kind === 'page' && !item.parent)
      totals.unclaimedRowPages++;
  totals.ambiguousFolderParents = [...ambiguousFolders]
    .filter((path) => !items.get(path)?.parent)
    .sort();
  for (const path of ambiguousFolders) uncertain.add(path);
  for (const path of heldBodies) uncertain.add(path);
  const confirmedRoots = new Set<string>();
  for (const item of items.values()) {
    if (item.standIn) continue;
    const id = idsByPath.get(item.path) ?? notionId(stem(item.path));
    const parent = id ? notionParents?.get(id) : undefined;
    if (parent?.parent === null) confirmedRoots.add(item.path);
    else if (item.row || parent?.parent) uncertain.add(item.path);
  }
  const origins = new Map<string, Item[]>();
  for (const item of items.values()) {
    if (item.standIn) continue;
    const source = archive.get(item.html ?? item.path)?.origin;
    const origin = sourceUnion && source ? archiveNamespace(source) : '';
    const group = origins.get(origin) ?? [];
    group.push(item);
    origins.set(origin, group);
  }
  totals.unresolvedParents = [...origins.values()].flatMap((group) =>
    unresolvedNotionParents(group, uncertain, confirmedRoots)
  );
  const unresolved = new Set(totals.unresolvedParents);
  // A database has no document. What its page held besides the table stays on
  // a page of the same name beside it.
  for (const item of [...items.values()]) {
    if (
      item.kind !== 'database' ||
      item.html !== item.path ||
      !item.hasContent ||
      nestingFailures.has(item.path)
    )
      continue;
    const { fragment } = parseNotionDocument(
      document,
      item.path,
      await documentText(archive.get(item.path)!)
    );
    if (!readDatabasePage(fragment, item)) continue;
    // The end of the path keeps the page from getting the ID of the database.
    const path = item.path + '#text';
    items.set(path, {
      id: generateId(IdType.Page),
      path,
      name: item.name,
      kind: 'page',
      html: item.path,
      parent: item.parent,
      textOf: { path: item.path, columns: item.columns },
    });
    if (unresolved.has(item.path)) unresolved.add(path);
  }
  const unresolvedId = unresolved.size ? generateId(IdType.Page) : rootId;
  if (unresolved.size)
    warnings.add(
      `Items with unresolved parents go under "${unresolvedNotionParentPage.name}" (${unresolved.size} total).`
    );
  const recordsById = new Map(
    [...items.values()]
      .filter(({ kind }) => kind === 'record')
      .map((item) => [item.id, item])
  );
  // Rows by the ID the export writes at the end of every file name, which
  // is what a relation cell points at. Matching on that rather than on the
  // path means a cell finds its row wherever the export put the file, and
  // whatever the cell's path is relative to.
  const recordsByArchiveId = new Map<string, Item>();
  for (const record of recordsById.values()) {
    const id = archiveSourceId(record.path);
    if (id && !recordsByArchiveId.has(id)) recordsByArchiveId.set(id, record);
  }
  const databaseIdOf = (item: Item) => {
    const id = idsByPath.get(item.path) ?? archiveDatabaseId(item.path);
    return id && csvById.get(id) !== null ? id : undefined;
  };
  const valuesOf = (item: Item) => values?.get(databaseIdOf(item) ?? '');
  const databasesByNotionId = new Map<string, Item>();
  for (const item of items.values()) {
    const id = item.kind === 'database' ? databaseIdOf(item) : undefined;
    if (id) databasesByNotionId.set(id, item);
  }
  // Every row has its ID by now, so a relation can name the rows it points
  // at instead of keeping their names as text.
  const relationLookup: RelationLookup = (_row, href) => {
    let target: Item | undefined;
    try {
      target = recordsByArchiveId.get(
        archiveSourceId(decodeURIComponent(href)) ?? ''
      );
    } catch {
      target = recordsByArchiveId.get(archiveSourceId(href) ?? '');
    }
    const database = target?.parent ? items.get(target.parent) : undefined;
    return target && database
      ? { recordId: target.id, databaseId: database.id }
      : undefined;
  };
  const addedColumns = new Map<Item, ReadonlySet<number>>();
  /** By the name of an added column, the rows whose result is not known. */
  const unroundedColumns = new Map<
    Item,
    Map<string, Map<string, UnknownResult>>
  >();
  if (values) {
    const added = {
      readFrom: '',
      readTo: '',
      databases: 0,
      columns: 0,
      values: 0,
      rowsNotRead: 0,
      incomplete: 0,
      withheld: 0,
    };
    const writer = createValueWriter(values, recordsByArchiveId, timeZone);
    for (const item of items.values()) {
      const table = valuesOf(item);
      if (item.kind !== 'database' || !table) continue;
      const withheld: [column: string, recordId: string][] = [];
      const missing = writer.missing(
        table,
        item.columns ?? [],
        ({ rowId, column, value }) => {
          const row = recordsByArchiveId.get(rowId);
          if (!row || row.parent !== item.path) return;
          withheld.push([column, row.id]);
          added.withheld++;
          totals.relationsWithheld.push({
            database: item.path,
            path: row.path,
            name: column,
            value,
            target: value,
            reason: 'not-checked',
            rollup: true,
          });
          totals.relationsWithheldCount++;
          warnings.add(relationsWithheldWarning);
        }
      );
      if (!missing.length) continue;
      const columns = [...(item.columns ?? [])];
      const start = columns.length;
      item.columns = [...columns, ...missing.map(({ column }) => column.name)];
      addedColumns.set(item, new Set(missing.map((_, index) => start + index)));
      const read = new Map(table.rows.map((row) => [row.id, row]));
      const unknown = new Map(
        missing.map(({ column }) => [
          column.name,
          new Map<string, UnknownResult>(),
        ])
      );
      for (const [column, recordId] of withheld)
        unknown.get(column)?.set(recordId, 'withheld');
      unroundedColumns.set(item, unknown);
      for (const recordId of item.records ?? []) {
        const row = recordsById.get(recordId)!;
        const rowId = archiveSourceId(row.path) ?? '';
        const source = read.get(rowId);
        if (!source) added.rowsNotRead++;
        const cells = missing.map(({ column, cells }) => {
          const value = source?.values[column.id];
          if (value?.complete === false) added.incomplete++;
          if (!value?.complete)
            unknown
              .get(column.name)!
              .set(row.id, value ? 'incomplete' : 'not-read');
          return cells.get(rowId) ?? '';
        });
        added.values += cells.filter(Boolean).length;
        row.values = [
          ...Array.from(
            { length: start },
            (_, index) => row.values?.[index] ?? ''
          ),
          ...cells,
        ];
      }
      added.databases++;
      added.columns += missing.length;
      if (!added.readFrom || table.readAt < added.readFrom)
        added.readFrom = table.readAt;
      if (table.readAt > added.readTo) added.readTo = table.readAt;
    }
    totals.addedFromNotion = added;
  }
  const rollupNames = readRollupNames(
    items.values(),
    readRelationTargets,
    (base, href) => {
      const path = localPath(base, href) ?? '';
      const id =
        archiveSourceId(
          localPath('', href.replace(/^(?:\.\.?\/)+/, '')) ?? ''
        ) ?? linkedNotionId(href);
      return (
        (sameArchiveSource(archive, base, path) && byPath.has(path)) ||
        parentNodes.has(id ?? '') ||
        recordsByArchiveId.has(id ?? '')
      );
    }
  );
  const databaseFields = new Map<string, ReturnType<typeof planNotionFields>>();
  const columnTypes: DatabaseColumnTypes[] = [];
  const plannedTables = new Map<string, PlannedTable>();
  for (const item of items.values()) {
    if (item.kind !== 'database') continue;
    const rows = (item.records ?? []).map((id) => recordsById.get(id)!);
    // The fields planner is told the row, not where it came from; this says
    // which row each one was, for the report.
    const rowPaths = new Map(rows.map((row) => [row, row.path] as const));
    const apiId = databaseIdOf(item);
    const apiSource = apiId ? notionRows?.databases[apiId] : undefined;
    const table = valuesOf(item);
    const apiFields =
      apiSource || table
        ? mergeFields(table ? valueFields(table) : {}, apiSource?.fields ?? {})
        : undefined;
    const related = (table?.columns ?? []).flatMap((column) => {
      const target = relatedDatabases(column)
        .map((id) => databasesByNotionId.get(id))
        .find((related) => related);
      const field = apiFields?.[column.name];
      return target && field?.type === 'relation'
        ? [[column.name, { ...field, databaseId: target.id }] as const]
        : [];
    });
    const columns = planNotionFields(
      item.columns ?? [],
      rows,
      warnings,
      item.name,
      (name) => totals.fieldFallbacks.push({ path: item.path, name }),
      apiFields && { ...apiFields, ...Object.fromEntries(related) },
      (typed) => totals.fieldsTypedFromApi.push({ path: item.path, ...typed }),
      timeZone,
      () =>
        warnings.add(
          'The export holds a time of day with no zone after it, and the run ' +
            'named no time zone, so the clock of the machine running this ' +
            "import was used. Set timeZone to the workspace's own zone to " +
            'read it the same way wherever this runs.'
        ),
      relationLookup,
      (withheld) => {
        totals.relationsWithheld.push({
          database: item.path,
          path: rowPaths.get(withheld.row) ?? '',
          name: withheld.name,
          value: withheld.value,
          target: withheld.target,
          reason: withheld.reason,
          ...(withheld.rollup && { rollup: true }),
        });
        totals.relationsWithheldCount++;
        if (withheld.rollup) warnings.add(relationsWithheldWarning);
      },
      rollupNames
    );
    databaseFields.set(item.path, columns);
    if (rows.some((row) => row.possibleDuplicate)) {
      const mark = addPossibleDuplicateColumn(columns, item.columns ?? []);
      for (const row of rows)
        if (row.possibleDuplicate) (row.values ??= [])[mark.column] = 'Yes';
      for (const added of addedRowPages)
        if (added.databasePath === item.path) added.markedBy = mark.name;
    }
    plannedTables.set(item.id, {
      item,
      rows,
      columns,
      apiId,
      apiSource,
      table,
      apiFields,
      unrounded: unroundedColumns.get(item),
    });
  }
  // Every column and row of the import is known by now, those that a rollup
  // reads in another database included.
  for (const calculation of planCalculations([...plannedTables.values()])) {
    const { item, columns } = plannedTables.get(calculation.databaseId)!;
    if (!calculation.problems)
      replaceWithCalculation(
        columns,
        calculation.sourceFieldId,
        calculation.field
      );
    const { databaseId: _, ...rest } = calculation;
    (totals.calculations ??= []).push({ path: item.path, ...rest });
  }
  for (const {
    item,
    rows,
    columns,
    apiId,
    apiSource,
    table,
    apiFields,
  } of plannedTables.values())
    columnTypes.push(
      describeColumns(
        item,
        rows,
        columns,
        apiId && apiFields
          ? {
              databaseId: apiId,
              fetchedAt: apiSource ? notionRows!.fetchedAt : table!.readAt,
              fields: apiFields,
            }
          : undefined
      )
    );
  // The title is always the first column, whatever the export calls it.
  const notExported = columnTypes.flatMap(({ source, columns }) =>
    columns.flatMap(({ name, sourceIndex, apiTypes, sourceTypes }) => {
      const type = apiTypes?.[0]?.type ?? sourceTypes[0]?.type;
      if (sourceIndex !== undefined || !type || type === 'title') return [];
      const shown = sourceTypes.reduce((sum, { rows }) => sum + rows, 0);
      return [{ path: source.path, name, type, ...(shown && { rows: shown }) }];
    })
  );
  if (notExported.length) totals.columnsNotExported = notExported;
  const unknown = columnTypes.filter(({ notionApi }) => !notionApi).length;
  if (unknown) totals.databasesWithoutSchema = unknown;
  // The pages of rows may have supplied a column their table left out.
  totals.sourceVersions = totals.sourceVersions?.map((version) => {
    const { unusedColumns, ...rest } = version;
    const table = items.get(version.path) ?? aliases.get(version.path);
    const known = new Set(
      table?.columns?.map((name) => name.trim().normalize('NFC'))
    );
    const missing = unusedColumns?.filter((name) => !known.has(name));
    return missing?.length ? { ...rest, unusedColumns: missing } : rest;
  });
  // Whether a block is the database or a view of it depends on where the
  // database ended up, so this waits for every parent and field.
  const embeds = planDatabaseEmbeds(embedded.resolved, databaseFields);
  for (const { item, embed, database, native, view } of embeds.placements) {
    item.embedTargets ??= new Map();
    item.embedTargets.set(embed.index, {
      path: view?.path ?? database.path,
      native,
    });
    if (native) continue;
    totals.linkedDatabaseViews++;
    if (!view) continue;
    byPath.set(view.path, database);
    embeddedViews.set(view.path, {
      id: generateId(IdType.DatabaseView),
      name: view.name,
      sorts: view.sorts,
    });
    const views = viewsByDatabase.get(database.path) ?? [];
    views.push(view.path);
    viewsByDatabase.set(database.path, views);
  }
  const embedDifferences = [
    // Notion may have settled a parent the archive was in two minds about.
    ...embedded.differences.filter(
      ({ path, code, setting }) =>
        code !== 'linked-db-parent-conflict' ||
        !embeds.placements.some(
          ({ item, embed, native }) =>
            native && item.path === path && embed.name === setting
        )
    ),
    ...embeds.differences,
  ];
  if (embedDifferences.length)
    totals.databaseEmbedDifferences = embedDifferences;
  if (embeds.placements.length)
    totals.databaseEmbeds = {
      homes: embeds.placements.filter(({ native }) => native).length,
      views: embeds.placements.filter(({ native }) => !native).length,
      sorted:
        embeds.databaseSorts.size +
        embeds.placements.filter(({ view }) => view?.sorts.length).length,
      parents: homeParents,
    };
  // A record shows nothing but its own document, so what is under it has to be
  // in there. A page lists its children without that.
  const rowChildren = new Map<Item, Item[]>();
  for (const item of items.values()) {
    const parent = item.parent ? items.get(item.parent) : undefined;
    if (parent?.kind !== 'record') continue;
    if (item.standIn) byPath.set(item.path, item);
    const children = rowChildren.get(parent) ?? [];
    children.push(item);
    rowChildren.set(parent, children);
  }
  const resolvePage = (base: string, href: string) =>
    (sameArchiveSource(archive, base, localPath(base, href) ?? '')
      ? byPath.get(localPath(base, href) ?? '')
      : undefined) ??
    parentNodes.get(referenceId(base, href) ?? archiveLinkId(base, href) ?? '');
  // A page can be saved before the one its link leads into, so the blocks
  // that links point at get their IDs first. Only those few pages are read
  // twice; a block the reader does not keep is not in the list.
  const linkedBlocks = new Map<string, { item: Item; id: string }>();
  const linkTargets = new Map<Item, Set<string>>();
  for (const { path, href } of blockLinks) {
    if (explicitAttachments.has(path)) continue;
    const item = href.startsWith('#')
      ? byPath.get(path)
      : resolvePage(path, href);
    if (!item?.html || item.kind === 'database') continue;
    const wanted = linkTargets.get(item) ?? new Set<string>();
    wanted.add(linkedBlockId(href)!);
    linkTargets.set(item, wanted);
  }
  for (const [item, wanted] of linkTargets) {
    if (nestingFailures.has(item.html!)) continue;
    const { fragment } = parseNotionDocument(
      document,
      item.html!,
      await documentText(archive.get(item.html!)!)
    );
    try {
      const { blocks } = readNotionBlocks({
        document,
        byPath,
        hasFile: (path) =>
          sameArchiveSource(archive, item.html!, path) && archive.has(path),
        warnings: new Set(),
        resolvePage,
        linkedBlocks: wanted,
      });
      for (const id of findLinkedBlocks(
        blocks(fragment.childNodes, item.html!)
      ))
        linkedBlocks.set(id, { item, id: generateId(IdType.Block) });
    } catch (error) {
      recordNestingFailure(error, item.html!);
    }
  }
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const insert = db.prepare(
    'INSERT INTO nodes(id, path, parent_id, attrs, source_id) VALUES (?, ?, ?, ?, ?)'
  );
  const insertFile = db.prepare(
    'INSERT INTO files(id, owner, path, size) VALUES (?, ?, ?, ?)'
  );

  const insertIcon = db.prepare(
    'INSERT INTO icons(node_id, path) VALUES (?, ?)'
  );
  const insertCalloutIcon = db.prepare(
    'INSERT INTO callout_icons(block_id, node_id, path) VALUES (?, ?, ?)'
  );
  const hasIcon = (source: string, path: string) => {
    const file = archive.get(path);
    return (
      !!file &&
      sameArchiveSource(archive, source, path) &&
      !!iconMimeType(path, file.size)
    );
  };
  // An emoji becomes the app's own. An image gets its ID from the server
  // when it is uploaded, so the node only notes which file it is.
  const avatarOf = (item: Item) => {
    if (!item.icon) return {};
    if ('emoji' in item.icon) {
      const avatar = emojiSkins().get(item.icon.emoji);
      if (avatar) return { avatar };
    } else if (hasIcon(item.html!, item.icon.image)) {
      insertIcon.run(item.id, item.icon.image);
      return {};
    }
    totals.missingIcons = (totals.missingIcons ?? 0) + 1;
    warnings.add(missingIconsWarning);
    return {};
  };
  const insertBody = db.prepare(
    'INSERT INTO body_updates(node_id, position, payload) VALUES (?, ?, ?)'
  );
  const insertLinkDocument = db.prepare(
    'INSERT INTO destination_links(node_id) VALUES(?)'
  );
  const add = (
    id: string,
    path: string,
    attrs: NodeAttributes,
    sourceId?: string
  ) => {
    if (!('parentId' in attrs) || !attrs.parentId)
      throw new Error('Invalid planned parent.');
    // Where a node came from is knowable only here, while the archive path
    // is still in hand. Once the node is in the workspace the path is gone,
    // and with it every way back to the page it was made from.
    // Generated views and attachments do not identify Notion pages, even
    // if their synthetic paths happen to contain an ID. Prefer the export
    // path, as the existing API enrichment does; an inline database can use
    // its archived owner ID when its path has none.
    const source =
      attrs.type === 'page' ||
      attrs.type === 'record' ||
      attrs.type === 'database'
        ? (archiveSourceId(path) ?? (sourceId && notionId(sourceId)))
        : undefined;
    const planned: NodeAttributes = source
      ? {
          ...attrs,
          metadata: {
            ...attrs.metadata,
            [NOTION_ID]: source,
            [NOTION_URL]: 'https://www.notion.so/' + source,
          },
        }
      : attrs;
    insert.run(
      id,
      path,
      attrs.parentId,
      JSON.stringify(planned),
      sourceId ?? null
    );
  };

  // A value its database has no column for stays with the text of an added
  // row, because no other place would say that it was there.
  const hasValueWithoutColumn = (item: Item) => {
    if (!item.possibleDuplicate) return false;
    const key = (name: string) => name.trim().normalize('NFC');
    const columns = new Set(items.get(item.parent!)?.columns?.map(key));
    return [...(item.properties ?? [])].some(
      ([name, property]) => property?.text && !columns.has(key(name))
    );
  };

  async function visit(item: Item) {
    if (visited.has(item.path)) return;
    if (visiting.has(item.path))
      throw new Error('Cycle in the Notion page hierarchy.');
    visiting.add(item.path);
    const parent = item.parent ? items.get(item.parent) : undefined;
    if (parent) await visit(parent);
    const parentId =
      parent?.id ?? (unresolved.has(item.path) ? unresolvedId : rootId);

    if (item.kind === 'database') {
      const columns = databaseFields.get(item.path)!;
      const rangeEnds = new Map(
        columns.flatMap(({ column, field, isRangeEnd }) =>
          isRangeEnd ? [[columns[column - 1]!.field.id, field.id] as const] : []
        )
      );
      const kept = new Set(
        columns.flatMap(({ field, keepsTextFor, isHidden }) =>
          keepsTextFor || isHidden ? [field.id] : []
        )
      );
      const fields = [
        'name',
        ...columns.flatMap(({ field, isRangeEnd }) =>
          isRangeEnd ? [] : [field.id]
        ),
      ];
      add(
        item.id,
        item.path,
        {
          type: 'database',
          parentId,
          name: item.name,
          ...avatarOf(item),
          nameField: { name: item.columns?.[0] || 'Name' },
          fields: Object.fromEntries(
            columns.map(({ field }) => [field.id, field])
          ),
        },
        item.sourceId
      );
      const sortedBy = (
        saved: DatabaseViewAttributes,
        sorts: Parameters<typeof savedSorts>[0] = []
      ): DatabaseViewAttributes => {
        if (!sorts.length) return saved;
        const { manualSort: _, manualRowOrder: __, ...sorted } = saved;
        return { ...sorted, sorts: savedSorts(sorts) };
      };
      const view = sortedBy(
        viewFor(item, fields, rangeEnds, kept),
        embeds.databaseSorts.get(item.path)
      );
      add(generateId(IdType.DatabaseView), item.path + '#table-view', view);
      totals.databases++;
      totals.tableViews++;
      let viewIndex = view.index;
      for (const path of viewsByDatabase.get(item.path) ?? []) {
        const embed = embeddedViews.get(path);
        if (embed) {
          viewIndex = generateFractionalIndex(viewIndex, null);
          add(embed.id, path, {
            ...sortedBy(viewFor(item, fields, rangeEnds, kept), embed.sorts),
            index: viewIndex,
            name: embed.name,
            inline: true,
          });
          totals.tableViews++;
          continue;
        }
        const projected = projectedViews.get(path)!;
        const { columnIndices, recordPaths, restrictRecords } =
          projected.projection;
        const recordIds = recordPaths.map(
          (recordPath) => items.get(recordPath)!.id
        );
        const visibleFields =
          columnIndices?.map((column) => fields[column]!) ?? fields;
        const savedView = viewFor(
          { id: item.id, records: recordIds, widths: projected.widths },
          visibleFields,
          rangeEnds,
          kept
        );
        for (const fieldId of [...fields, ...rangeEnds.values()]) {
          if (!savedView.fields![fieldId])
            savedView.fields![fieldId] = { id: fieldId, display: false };
        }
        viewIndex = generateFractionalIndex(viewIndex, null);
        add(projected.id, path, {
          ...savedView,
          index: viewIndex,
          name: projected.name,
          // The view exists for one embedded block on one page. It is not a
          // tab the database offers everyone who opens it.
          inline: true,
          ...(restrictRecords && { recordIds }),
        });
        totals.tableViews++;
      }
    } else {
      const columns = parent ? (databaseFields.get(parent.path) ?? []) : [];
      const avatar = avatarOf(item);
      const attrs: NodeAttributes =
        item.kind === 'record'
          ? {
              type: 'record',
              name: item.name,
              ...avatar,
              parentId,
              databaseId: parentId,
              fields: buildNotionRecordFields(columns, item),
            }
          : {
              type: 'page',
              name: item.name,
              ...avatar,
              parentId,
              ...(item.metadata && { metadata: item.metadata }),
            };
      // A row without a page of its own comes from the file of its database.
      const source =
        item.kind === 'record' && parent && !item.html
          ? parent.path
          : item.path;
      const reader = readNotionBlocks({
        document,
        byPath,
        hasFile: (path) =>
          sameArchiveSource(archive, item.html ?? source, path) &&
          archive.has(path),
        hasIcon: (path) => hasIcon(item.html ?? source, path),
        warnings,
        resolvePage,
        linkedBlocks,
      });
      let content: ReturnType<typeof reader.blocks> = [];
      // A field holds the names of a row's files and not the files.
      let propertyFiles: { name: string; links: Element[] }[] = [];
      if (item.html) {
        try {
          if (!nestingFailures.has(item.html)) {
            const { fragment, propertyTable } = parseNotionDocument(
              document,
              item.html,
              await documentText(archive.get(item.html)!)
            );
            if (item.textOf) readDatabasePage(fragment, item.textOf);
            for (const [index, table] of Array.from(
              fragment.querySelectorAll('table.collection-content')
            ).entries()) {
              const path = item.inline?.get(index);
              if (path) {
                table.setAttribute('data-notion-import-database', path);
                if (item.inlineViews?.has(index))
                  table.setAttribute('data-notion-import-database-view', '');
              }
            }
            for (const [index, embed] of Array.from(
              fragment.querySelectorAll(databaseEmbedSelector)
            ).entries()) {
              const target = item.embedTargets?.get(index);
              if (!target) continue;
              embed.setAttribute('data-notion-import-database', target.path);
              if (!target.native)
                embed.setAttribute('data-notion-import-database-view', '');
            }
            content = reader.blocks(fragment.childNodes, item.html);
            if (item.kind === 'record')
              propertyFiles = Array.from(
                propertyTable?.querySelectorAll<HTMLTableRowElement>(
                  'tr.property-row-file'
                ) ?? [],
                (row) => ({
                  name: row.cells[0]?.textContent?.trim() ?? '',
                  links: Array.from(
                    row.cells[1]?.querySelectorAll('a[href],img[src]') ?? []
                  ),
                })
              );
            // The text is read first, so a page it places stays there.
            const values =
              (item.kind === 'page' && item.row) || hasValueWithoutColumn(item)
                ? rowValuesTable(document, propertyTable, {
                    properties: item.properties,
                    hasPage: (href) => !!resolvePage(item.html!, href),
                    rollupNames,
                    onRelationWithheld: (withheld) => {
                      totals.relationsWithheld.push({
                        path: item.path,
                        ...withheld,
                      });
                      totals.relationsWithheldCount++;
                      warnings.add(relationsWithheldWarning);
                    },
                  })
                : null;
            if (values) {
              // An empty file cannot be uploaded. Its name is still a value.
              for (const link of Array.from(
                values.querySelectorAll('a[href]')
              )) {
                const target = localPath(
                  item.html,
                  link.getAttribute('href') ?? ''
                );
                if (target && archive.get(target)?.size === 0)
                  link.replaceWith(
                    link.textContent?.trim() || target.split('/').at(-1)!
                  );
              }
              content.unshift(...reader.blocks([values], item.html));
              totals.rowValuePages!++;
            }
            if (reader.calloutDifferences.length)
              (totals.calloutDifferences ??= []).push(
                ...reader.calloutDifferences
              );
          }
        } catch (error) {
          recordNestingFailure(error, item.html);
        }
        if (reader.nesting.deepest > (totals.deepestNesting?.depth ?? 0))
          totals.deepestNesting = {
            path: item.html,
            depth: reader.nesting.deepest,
          };
        if (nestingFailures.has(item.html)) {
          add(item.id, item.path, attrs);
          if (item.kind === 'record') totals.records++;
          else totals.pages++;
          visiting.delete(item.path);
          visited.add(item.path);
          return;
        }
      } else if (item.standIn) {
        const href =
          item.standIn.notionId &&
          'https://www.notion.so/' + item.standIn.notionId.replace(/-/g, '');
        content = [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text:
                  item.standIn.text ??
                  'このページは移行時に作られたものです。Notionにある元のページは書き出しに含まれていなかったため、下にぶら下がるページの並びを保つために名前だけを置いています。',
              },
            ],
          },
          ...(href
            ? [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: href,
                      marks: [{ type: 'link', attrs: { href } }],
                    },
                  ],
                },
              ]
            : []),
        ];
      } else if (item.kind === 'record') {
        const column = parent?.columns?.indexOf('Body') ?? -1;
        const value = item.values?.[column];
        if (value)
          content = [
            { type: 'paragraph', content: [{ type: 'text', text: value }] },
          ];
        // A CSV gives a file as its encoded path. Text that only looks like
        // one is no file of the export.
        const added = parent && addedColumns.get(parent);
        propertyFiles = (parent?.columns ?? []).map((name, index) => ({
          name,
          links: (added?.has(index) ? '' : (item.values?.[index] ?? ''))
            .split(/,\s*/)
            .filter((value) => value.includes('/'))
            .map((value) => {
              const link = document.createElement('a');
              link.setAttribute('href', value.trim());
              return link;
            }),
        }));
        if (item.linkedBody)
          content.push({
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: 'Open original record',
                marks: [
                  {
                    type: 'link',
                    attrs: { href: 'import:' + item.linkedBody },
                  },
                ],
              },
            ],
          });
      }
      if (propertyFiles.length) {
        const attached = new Set<string>();
        const look = (blocks: typeof content): void => {
          for (const { attrs, content: inner } of blocks) {
            if (attrs?.importAttachmentPath)
              attached.add(attrs.importAttachmentPath as string);
            if (inner) look(inner);
          }
        };
        look(content);
        const base = item.html ?? source;
        for (const { name, links } of propertyFiles) {
          const files = links.flatMap((link) => {
            const path = localPath(
              base,
              link.getAttribute('href') ?? link.getAttribute('src') ?? ''
            );
            // An empty file cannot be uploaded. Its name stays in the field.
            if (
              !path ||
              attached.has(path) ||
              byPath.has(path) ||
              /\.(csv|html?|md)$/i.test(path) ||
              !archive.get(path)?.size
            )
              return [];
            const blocks = reader
              .blocks([link], base)
              .filter(({ attrs }) => attrs?.importAttachmentPath === path);
            if (blocks.length) attached.add(path);
            return blocks;
          });
          if (!files.length) continue;
          content.push(
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: name || 'Files',
                  marks: [{ type: 'bold' }],
                },
              ],
            },
            ...files
          );
          totals.rowPropertyFiles += files.length;
        }
      }
      const children = rowChildren.get(item) ?? [];
      if (children.length) {
        const shown = new Set<Item | undefined>();
        const look = (blocks: typeof content): void => {
          for (const { attrs, content: inner } of blocks) {
            if (attrs?.importTarget)
              shown.add(byPath.get(attrs.importTarget as string));
            if (inner) look(inner);
          }
        };
        look(content);
        for (const child of children) {
          if (shown.has(child)) continue;
          content.push({
            type: child.kind === 'database' ? 'database' : 'page',
            attrs: {
              importTarget: child.path,
              inline: child.kind === 'database',
            },
          });
          totals.rowChildrenShown++;
        }
      }
      const plannedFiles: {
        id: string;
        path: string;
        attrs: NodeAttributes;
        size: number;
      }[] = [];
      const resolveBlocks = (blocks: typeof content): void => {
        for (const block of blocks) {
          const attachment = block.attrs?.importAttachmentPath as
            | string
            | undefined;
          const target = block.attrs?.importTarget as string | undefined;
          if (attachment) {
            const file = archive.get(attachment)!;
            const info = reader.attachments.get(attachment)!;
            if (!file.size)
              throw new Error('Empty referenced attachment: ' + attachment);
            if (maxFileBytes && file.size > maxFileBytes) {
              if (!oversizedPaths.has(attachment)) {
                oversizedPaths.add(attachment);
                totals.oversizedFiles.push({
                  path: attachment,
                  name: info.name,
                  size: file.size,
                });
              }
              warnings.add(
                'Some attachments exceed the configured one-file limit. They were kept as text and were not uploaded.'
              );
              block.type = 'paragraph';
              block.content = [{ type: 'text', text: info.name }];
              block.attrs = { id: generateId(IdType.Block) };
              continue;
            }
            const id = generateId(IdType.File);
            const extension =
              info.name.match(/\.[A-Za-z0-9]{1,16}$/)?.[0] ?? '';
            plannedFiles.push({
              id,
              path: attachment,
              size: file.size,
              attrs: {
                type: 'file',
                parentId: item.id,
                subtype: info.subtype,
                name: info.name,
                originalName: info.name,
                mimeType: info.mimeType,
                extension,
                size: file.size,
                version: '1',
                status: FileStatus.Pending,
              },
            });
            block.attrs = { id, ...readImageLayout(block.attrs) };
          } else if (target) {
            const id = byPath.get(target)?.id;
            if (!id) throw new Error('Missing target: ' + target);
            const sourceViewId = (
              projectedViews.get(target) ?? embeddedViews.get(target)
            )?.id;
            block.attrs = block.attrs?.importLinkedView
              ? {
                  // The block is the view, so it carries an ID of its own and
                  // points at the database it shows.
                  id: generateId(IdType.Block),
                  inline: true,
                  sourceDatabaseId: id,
                  ...(sourceViewId && { sourceViewId }),
                }
              : { id, inline: block.attrs?.inline };
            totals.rewrittenLinks++;
          } else if (block.type !== 'text' && block.type !== 'hardBreak') {
            const { importBlockId, importIconPath, ...attrs } =
              block.attrs ?? {};
            const linked = linkedBlocks.get(importBlockId);
            const id =
              linked?.item === item ? linked.id : generateId(IdType.Block);
            block.attrs = { ...attrs, id };
            if (importIconPath)
              insertCalloutIcon.run(id, item.id, String(importIconPath));
          }
          for (const mark of block.marks ?? []) {
            const href = String(mark.attrs?.href ?? '');
            if (mark.type !== 'link' || !href.startsWith('import:')) continue;
            const page = byPath.get(href.slice(7));
            const id = page?.id;
            if (!id) throw new Error('Missing target: ' + href);
            const linked = linkedBlocks.get(mark.attrs?.importBlockId);
            mark.attrs = {
              // A block that was not imported leaves a link to its page.
              href: plannedHref(
                id,
                linked?.item === page ? linked.id : undefined
              ),
              [DESTINATION_LINK_ATTRIBUTE]: id,
            };
            totals.rewrittenLinks++;
          }
          if (block.content) resolveBlocks(block.content);
        }
      };
      resolveBlocks(content);
      const body = mapContentsToBlocks(item.id, content, new Map());
      const hasDestinationLinks = Object.values(body).some((block) =>
        block.content?.some((leaf) =>
          leaf.marks?.some(
            (mark) =>
              mark.type === 'link' && mark.attrs?.[DESTINATION_LINK_ATTRIBUTE]
          )
        )
      );
      const plan = planDocument(item.id, body);
      if (hasDestinationLinks && !plan.blocked) insertLinkDocument.run(item.id);
      if (plan.bytes > MUTATION_LIMIT) {
        totals.largeDocuments.push({
          path: item.path,
          kind: item.kind,
          singleRequestBytes: plan.bytes,
          updates: plan.updates.length,
          status: plan.blocked ? 'blocked' : 'split',
        });
        if (plan.blocked) totals.blockedDocuments++;
      }
      add(item.id, item.path, attrs);
      for (const [position, mutation] of plan.updates.entries())
        insertBody.run(item.id, position, JSON.stringify(mutation));
      for (const file of plannedFiles) {
        add(file.id, item.path + '#file-' + file.id, file.attrs);
        insertFile.run(file.id, item.id, file.path, file.size);
        totals.attachments++;
        totals.attachmentBytes += file.size;
      }
      if (item.kind === 'record') totals.records++;
      else totals.pages++;
    }
    visiting.delete(item.path);
    visited.add(item.path);
  }

  db.exec('BEGIN');
  try {
    if (sourceUnion) {
      const representatives = new Set(sourceUnion.representatives);
      const insertSource = db.prepare(
        'INSERT INTO zip_source_entries VALUES (?,?,?,?,?,?,?,?)'
      );
      for (const [path, entry] of archive) {
        const origin = entry.origin;
        if (!origin) throw new Error('Missing source ZIP provenance.');
        const alias = sourceUnion.aliases.get(path);
        const held = sourceUnion.held.has(path);
        const identified = !!alias || held || representatives.has(path);
        const kind = sourceUnion.attachments.has(path)
          ? 'file'
          : /\.csv$/i.test(path)
            ? 'csv'
            : /\.(html?|md)$/i.test(path)
              ? 'document'
              : 'file';
        insertSource.run(
          path,
          origin.source,
          origin.path,
          alias ?? path,
          identified ? (archiveSourceId(path) ?? null) : null,
          kind,
          alias
            ? 'alias'
            : held
              ? 'conflict'
              : representatives.has(path)
                ? 'canonical'
                : kind === 'file'
                  ? 'file'
                  : 'unidentified',
          entry.size
        );
      }
      if (sourceUnion.conflicts.length)
        warnings.add(
          'Conflicting source variants are held. Applying this input set is blocked until those differences are resolved.'
        );
    }
    // The destination parent, like the workspace a link points into, is
    // apply's to fill in.
    add(rootId, '#root', {
      type: 'page',
      name: rootName,
      parentId: PLACEHOLDER_PARENT_ID,
    });
    if (unresolved.size)
      add(unresolvedId, unresolvedNotionParentPage.path, {
        type: 'page',
        name: unresolvedNotionParentPage.name,
        parentId: rootId,
      });
    for (const item of items.values()) await visit(item);
    const assignedFiles = new Set(
      db
        .prepare(
          'SELECT path FROM files UNION SELECT path FROM icons UNION SELECT path FROM callout_icons'
        )
        .all()
        .map((row) => String(row.path))
    );
    let unassignedUploads = 0;
    for (const path of archive.keys())
      if (
        isExportAttachment(path) &&
        !assignedFiles.has(path) &&
        !oversizedPaths.has(path)
      )
        unassignedUploads++;
    if (unassignedUploads)
      totals.unassignedExportAttachments = unassignedUploads;
    if (totals.blockedDocuments)
      warnings.add(
        'Some document metadata cannot fit in a bounded API update. The plan is complete, and apply is blocked until those documents can be migrated without loss.'
      );
    totals.nestingFailures = [...nestingFailures.values()];
    totals.blockedDocuments += totals.nestingFailures.length;
    if (totals.nestingFailures.length)
      warnings.add(
        'Some document bodies exceed the nesting or parser limit. Their source paths are listed in nestingFailures. Apply is blocked, and the other document plans have been retained.'
      );
    if (totals.rowValuePages)
      warnings.add(rowValuesWarning(totals.rowValuePages));
    totals.warnings = [...warnings];
    totals.reservedNodes = recordReservations(db, totals);
    if (sourceUnion) putMeta(db, 'source-roots', sourceUnion.roots);
    putMeta(db, 'database-column-types', columnTypes);
    putMeta(db, 'portableDestination', true);
    putMeta(db, 'summary', totals);
    db.exec('COMMIT');
    return totals;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
