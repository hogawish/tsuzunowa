import {
  compareString,
  generateFractionalIndex,
  getIdType,
  IdType,
  isConvertibleField,
  isFormula,
  mapFormulaFields,
  previousFields,
  readFieldCell,
  SpecialId,
  TRANSFER_ORIGIN_KEY,
  type Block,
  type DatabaseAttributes,
  type DatabaseViewAttributes,
  type FieldAttributes,
  type FieldValue,
  type FolderAttributes,
  type PageAttributes,
  type RecordAttributes,
  type SelectOptionAttributes,
  type SpaceAttributes,
} from '@colanode/core';

import type {
  TransferDatabase,
  TransferFile,
  TransferManifest,
  TransferNode,
  TransferNoteCode,
  TransferSpace,
} from './format';
import { createRandomId, type NewId } from './ids';
import {
  mapBody,
  mapValue,
  mapView,
  planBlockIds,
  type BodyNote,
  type DatabaseMap,
} from './mapping';

export type ImportNoteCode =
  | BodyNote
  | TransferNoteCode
  | 'person-not-linked'
  | 'record-not-linked'
  | 'relation-without-database'
  | 'filter-changed'
  | 'column-not-here'
  | 'column-ambiguous'
  | 'option-not-here'
  | 'option-ambiguous'
  | 'person-left-out'
  | 'record-left-out';

export type ImportNote = {
  code: ImportNoteCode;
  /** The page, row or database it is about. */
  item?: string;
  detail?: string;
  count?: number;
};

export type PlannedBody = {
  blocks: Record<string, Block>;
  notes: ImportNote[];
};

export type PlannedItem = {
  id: string;
  parentId: string;
  source: TransferNode;
  attributes:
    | PageAttributes
    | FolderAttributes
    | DatabaseAttributes
    | RecordAttributes;
  views: { id: string; attributes: DatabaseViewAttributes }[];
  files: TransferFile[];
  /** Writes the body once it is known which attachments arrived. */
  buildBody: ((fileIds: ReadonlyMap<string, string>) => PlannedBody) | null;
};

/** Made before the items, which are in it. */
export type PlannedSpace = {
  id: string;
  source: TransferSpace;
  attributes: SpaceAttributes;
};

export type TransferPlan = {
  /** Only for a file with a whole workspace. */
  spaces: PlannedSpace[];
  items: PlannedItem[];
  notes: ImportNote[];
  /** The database the rows are added to, instead of making a new one. */
  into?: {
    databaseId: string;
    /** Options to add first, by the id of their column. */
    options: Record<string, SelectOptionAttributes[]>;
    /** The columns as they were when this was planned. */
    fields: Record<string, FieldAttributes>;
    /** Columns of the file whose name does not say which one is meant. */
    ambiguous: AmbiguousColumn[];
    /** Whether the columns still take the rows as they were planned. */
    differs: (
      fields: Record<string, FieldAttributes>,
      since: 'preview' | 'start'
    ) => boolean;
  };
};

export type AmbiguousColumn = {
  id: string;
  name: string;
  /** Where it stands among the columns of the file, from 1. */
  position: number;
  candidates: { id: string; name: string; position: number }[];
  chosen: string | null;
  /** How many rows have a value in it. */
  rows: number;
  /** One of its values, to tell it from its namesake. */
  example?: string;
};

export type IntoDatabase = {
  id: string;
  fields: Record<string, FieldAttributes>;
  /** Whether options its columns do not have may be added to them. */
  addOptions: boolean;
  /** The column to fill, for each one of the file that could be several. */
  columns?: ReadonlyMap<string, string>;
};

export type PlanOptions = {
  /** What the pages go into. A file with whole spaces brings its own. */
  parentId: string;
  /** Who can open the spaces of the file. Nobody else can at first. */
  ownerId?: string;
  workspaceId: string;
  /** The person at the destination for each person in the file, if any. */
  people: ReadonlyMap<string, string | null>;
  /** Ids outside the file that this person can read at the destination. */
  existing: ReadonlySet<string>;
  /** Adds the rows of the file to this database. */
  into?: IntoDatabase;
  /** How new ids are made. Without it, every plan gets ids of its own. */
  newId?: NewId;
  /** Leaves links to pages outside the file as text. */
  sourceHasNoAddress?: boolean;
};

const idTypes = {
  space: IdType.Space,
  page: IdType.Page,
  folder: IdType.Folder,
  database: IdType.Database,
  record: IdType.Record,
};

/** Every id a file refers to without holding the node itself. */
export const outsideReferences = (manifest: TransferManifest) =>
  manifest.outside.filter((node) => node.kind !== 'file').map(({ id }) => id);

const uniqueName = (name: string, taken: Set<string>) => {
  let value = name;
  for (let number = 2; taken.has(value); number++) value = `${name} ${number}`;
  taken.add(value);
  return value;
};

type PlannedDatabase = {
  map: DatabaseMap;
  fields: Record<string, FieldAttributes>;
  /**
   * The text column that keeps the names a column could not link. A database
   * that was there before gets no such column.
   */
  companion: ((field: FieldAttributes) => string) | null;
};

/** The columns by id, with what each was before its type was changed. */
const columnsOf = (database: TransferDatabase) =>
  new Map(
    database.fields
      .flatMap((field) => [field, ...previousFields(field)])
      .map((field) => [field.id, field])
  );

const planDatabase = (
  database: TransferDatabase,
  resolve: Pick<DatabaseMap, 'node' | 'person'>,
  newId: NewId
): PlannedDatabase => {
  const fieldIds = new Map<string, string>();
  const optionIds = new Map<string, string>();
  const mapOptions = (options: Record<string, SelectOptionAttributes>) =>
    Object.fromEntries(
      Object.values(options)
        .sort((a, b) => compareString(a.index, b.index))
        .map((option) => {
          // An option keeps its id when the type of its column is changed.
          const optionId =
            optionIds.get(option.id) ??
            newId(IdType.SelectOption, `${database.id}:${option.id}`);
          optionIds.set(option.id, optionId);
          return [optionId, { ...option, id: optionId }];
        })
    );
  const fields: Record<string, FieldAttributes> = {};
  for (const field of database.fields) {
    const id = newId(IdType.Field, `${database.id}:${field.id}`);
    fieldIds.set(field.id, id);
    const mapped = { ...field, id };
    if (mapped.type === 'select' || mapped.type === 'multi_select') {
      if (mapped.options) mapped.options = mapOptions(mapped.options);
    } else if (mapped.type === 'relation' && mapped.databaseId)
      mapped.databaseId = resolve.node(mapped.databaseId);
    if (isConvertibleField(mapped) && mapped.previous)
      mapped.previous = mapped.previous.map((version) => {
        const versionId = newId(IdType.Field, `${database.id}:${version.id}`);
        fieldIds.set(version.id, versionId);
        return {
          ...version,
          id: versionId,
          ...(version.options && { options: mapOptions(version.options) }),
        };
      });
    fields[id] = mapped;
  }

  const names = new Set(database.fields.map((field) => field.name));
  const companions = new Map<string, string>();
  const sorted = [...database.fields].sort((a, b) =>
    compareString(a.index, b.index)
  );
  return {
    fields,
    map: {
      fields: columnsOf(database),
      field: (id) => fieldIds.get(id) ?? null,
      option: (id) => optionIds.get(id) ?? null,
      ...resolve,
    },
    companion: (field) => {
      const known = companions.get(field.id);
      if (known) return known;
      const id = newId(IdType.Field, `${database.id}:${field.id}:names`);
      const next = sorted.find(
        (other) => compareString(other.index, field.index) > 0
      );
      fields[id] = {
        id,
        type: 'text',
        name: uniqueName(`${field.name} (not linked)`, names),
        index: generateFractionalIndex(field.index, next?.index ?? null),
      };
      companions.set(field.id, id);
      return id;
    },
  };
};

/**
 * Points the rollups and formulas of a planned database at the new ids of its
 * own columns and of the columns they read. Run once every database has its new
 * ids.
 */
const planRollups = (
  { fields, map }: PlannedDatabase,
  databases: ReadonlyMap<string, PlannedDatabase>
) => {
  for (const field of Object.values(fields)) {
    if (field.type !== 'rollup') continue;
    if (isFormula(field))
      field.expression = mapFormulaFields(field.expression, (id) =>
        id === SpecialId.Name ? id : (map.field(id) ?? id)
      );
    if (!field.relationFieldId) continue;
    const relation = map.fields.get(field.relationFieldId);
    const target =
      relation?.type === 'relation' && relation.databaseId
        ? databases.get(relation.databaseId)
        : undefined;
    field.relationFieldId = map.field(field.relationFieldId);
    // A database that is not in the file keeps its columns.
    if (target && field.targetFieldId)
      field.targetFieldId = target.map.field(field.targetFieldId);
  }
};

const optionsOf = (field: FieldAttributes) =>
  (field.type === 'select' || field.type === 'multi_select') && field.options
    ? Object.values(field.options).sort((a, b) =>
        compareString(a.index, b.index)
      )
    : [];

const sameName = (a: string, b: string) => a.trim() === b.trim();

/**
 * Pairs what is called the same on both sides. A name that more than one has
 * on either side says nothing about which is meant, so those stay open. What
 * has the same id is the same thing, whatever else shares its name.
 */
const pairByName = <T extends { id: string; name: string }>(
  sources: readonly T[],
  targets: readonly T[],
  comparable: (source: T, target: T) => boolean = () => true
) => {
  const pairs = new Map<string, string>();
  const open = new Map<string, T[]>();
  const fits = (source: T, target: T) =>
    sameName(source.name, target.name) && comparable(source, target);
  for (const source of sources) {
    const candidates = targets.filter((target) => fits(source, target));
    if (candidates.length === 0) continue;
    const same = candidates.find((target) => target.id === source.id);
    const rivals = sources.filter((other) => fits(other, candidates[0]!));
    if (same) pairs.set(source.id, same.id);
    else if (candidates.length === 1 && rivals.length === 1)
      pairs.set(source.id, candidates[0]!.id);
    else open.set(source.id, candidates);
  }
  return { pairs, open };
};

type ColumnMatch = {
  columns: Map<string, string>;
  /** Columns that could be more than one, with those they could be. */
  openColumns: Map<string, FieldAttributes[]>;
  options: Map<string, string>;
  openOptions: Set<string>;
  /** Options with a name the column does not have, by the id of the column. */
  missingOptions: Map<string, SelectOptionAttributes[]>;
};

/**
 * Finds the column of a database for each one in the file: the same name and
 * type, and for a relation the same database behind it.
 */
const matchColumns = (
  database: TransferDatabase,
  fields: Record<string, FieldAttributes>,
  choices: ReadonlyMap<string, string> | undefined,
  node: DatabaseMap['node']
): ColumnMatch => {
  const targets = Object.values(fields).sort((a, b) =>
    compareString(a.index, b.index)
  );
  const { pairs: columns, open: openColumns } = pairByName(
    database.fields,
    targets,
    (field, target) =>
      target.type === field.type &&
      (field.type !== 'relation' ||
        target.type !== 'relation' ||
        (!!field.databaseId && node(field.databaseId) === target.databaseId))
  );
  const taken = new Set(columns.values());
  for (const field of database.fields) {
    const choice = choices?.get(field.id);
    if (
      !choice ||
      taken.has(choice) ||
      !openColumns.get(field.id)?.some((target) => target.id === choice)
    )
      continue;
    columns.set(field.id, choice);
    taken.add(choice);
  }

  const options = new Map<string, string>();
  const openOptions = new Set<string>();
  const missingOptions = new Map<string, SelectOptionAttributes[]>();
  for (const field of database.fields) {
    const targetId = columns.get(field.id);
    if (!targetId) continue;
    const source = optionsOf(field);
    const { pairs, open } = pairByName(source, optionsOf(fields[targetId]!));
    pairs.forEach((to, from) => options.set(from, to));
    open.forEach((_, id) => openOptions.add(id));
    for (const option of source) {
      if (pairs.has(option.id) || open.has(option.id)) continue;
      if (source.some((o) => o !== option && sameName(o.name, option.name)))
        openOptions.add(option.id);
      else
        missingOptions.set(targetId, [
          ...(missingOptions.get(targetId) ?? []),
          option,
        ]);
    }
  }
  return { columns, openColumns, options, openOptions, missingOptions };
};

const sameEntries = (
  planned: ReadonlyMap<string, string>,
  now: ReadonlyMap<string, string>
) => [...planned].every(([from, to]) => now.get(from) === to);

const fitDatabase = (
  database: TransferDatabase,
  into: IntoDatabase,
  resolve: Pick<DatabaseMap, 'node' | 'person'>,
  /** Options the rows turn out to use, known once those are planned. */
  usedLater: ReadonlySet<string>,
  newId: NewId
) => {
  const match = matchColumns(database, into.fields, into.columns, resolve.node);
  const optionIds = new Map(match.options);
  const added: Record<string, SelectOptionAttributes[]> = {};
  if (into.addOptions)
    for (const [columnId, options] of match.missingOptions)
      added[columnId] = options.map((option) => {
        const id = newId(IdType.SelectOption, `${database.id}:${option.id}`);
        optionIds.set(option.id, id);
        return { ...option, id };
      });

  const planned: PlannedDatabase = {
    fields: into.fields,
    map: {
      fields: columnsOf(database),
      field: (id) => match.columns.get(id) ?? null,
      option: (id) => optionIds.get(id) ?? null,
      ...resolve,
    },
    companion: null,
  };
  return {
    planned,
    added,
    match,
    differs: (
      fields: Record<string, FieldAttributes>,
      since: 'preview' | 'start'
    ) => {
      const now = matchColumns(database, fields, into.columns, resolve.node);
      if (since === 'preview')
        return !(
          sameEntries(match.columns, now.columns) &&
          sameEntries(now.columns, match.columns) &&
          sameEntries(match.options, now.options) &&
          sameEntries(now.options, match.options) &&
          [...now.openColumns.keys()].join() ===
            [...match.openColumns.keys()].join() &&
          [...now.openOptions].join() === [...match.openOptions].join()
        );
      // From here on it only matters that what is written still fits.
      const used = new Map(
        [...optionIds].filter(
          ([from, to]) => match.options.has(from) || usedLater.has(to)
        )
      );
      return !(
        sameEntries(match.columns, now.columns) &&
        sameEntries(used, now.options)
      );
    },
  };
};

/** Gives everything its new id and rewrites what refers to it. */
export const planTransfer = (
  manifest: TransferManifest,
  options: PlanOptions
): TransferPlan => {
  const { parentId, workspaceId, people, existing, into } = options;
  const newId = options.newId ?? createRandomId;
  const root = manifest.nodes[0];
  if (into && root?.kind !== 'database')
    throw new Error(
      'This file holds a page, not the rows of a database. Import it from the menu of a page or Space.'
    );
  const isInto = (id: string) => !!into && id === root!.id;
  // In the order of the file: the sidebar and unsorted tables order by id.
  const spaces = manifest.spaces ?? [];
  const nodeIds = new Map([
    ...spaces.map(
      ({ id }, position) => [id, newId(idTypes.space, id, position)] as const
    ),
    ...manifest.nodes.map(
      (node, position) =>
        [node.id, newId(idTypes[node.kind], node.id, position)] as const
    ),
  ]);
  if (into) nodeIds.set(root!.id, into.id);
  const viewIds = new Map(
    manifest.nodes.flatMap((node) =>
      node.kind === 'database' && !isInto(node.id)
        ? node.views.map(
            (view) => [view.id, newId(IdType.DatabaseView, view.id)] as const
          )
        : []
    )
  );
  const imported = (id: string) => nodeIds.get(id) ?? null;
  const node = (id: string) => imported(id) ?? (existing.has(id) ? id : null);
  const person = (id: string) => people.get(id) ?? null;

  const names = new Map<string, string>([
    ...manifest.outside.map(({ id, name }) => [id, name] as const),
    ...spaces.map(({ id, name }) => [id, name] as const),
    ...manifest.nodes.map(({ id, name }) => [id, name] as const),
  ]);
  const personNames = new Map(
    manifest.people.map(({ id, name }) => [id, name])
  );
  const files = new Map<string, TransferFile[]>();
  const fileNames = new Map(manifest.outside.map(({ id, name }) => [id, name]));
  for (const file of manifest.files) {
    fileNames.set(file.id, file.name);
    const siblings = files.get(file.parentId);
    if (siblings) siblings.push(file);
    else files.set(file.parentId, [file]);
  }
  const blockIds = new Map(
    manifest.nodes.flatMap((item) =>
      'body' in item && item.body
        ? [
            [
              item.id,
              planBlockIds(item.id, item.body, imported, newId),
            ] as const,
          ]
        : []
    )
  );

  const notes: ImportNote[] = manifest.notes
    // The views of the file are not used when its rows are added.
    .filter(
      ({ code, nodeId }) =>
        !(code === 'inline-view-unused' && nodeId && isInto(nodeId))
    )
    .map(({ code, nodeId, detail, count }) => ({
      code,
      item: nodeId && names.get(nodeId),
      detail,
      count,
    }));

  const databases = new Map<string, PlannedDatabase>();
  const usedOptions = new Set<string>();
  let fit: ReturnType<typeof fitDatabase> | null = null;
  for (const item of manifest.nodes) {
    if (item.kind !== 'database') continue;
    if (into && isInto(item.id)) {
      fit = fitDatabase(item, into, { node, person }, usedOptions, newId);
      databases.set(item.id, fit.planned);
    } else databases.set(item.id, planDatabase(item, { node, person }, newId));
  }
  for (const [id, planned] of databases)
    if (!isInto(id)) planRollups(planned, databases);

  const currentFields = new Map(
    manifest.nodes.flatMap((item) =>
      item.kind === 'database'
        ? item.fields.map((field) => [field.id, field] as const)
        : []
    )
  );
  const planValues = (
    record: Extract<TransferNode, { kind: 'record' }>
  ): Record<string, FieldValue> => {
    const database = databases.get(record.parentId!)!;
    const values: Record<string, FieldValue> = {};
    if (fit)
      for (const field of currentFields.values())
        if (readFieldCell(record.values, field).original !== null)
          notes.push({
            code: 'unsupported-value',
            item: record.name,
            detail: field.name,
          });
    for (const [id, value] of Object.entries(record.values)) {
      const field = database.map.fields.get(id);
      if (!field) {
        notes.push({ code: 'value-without-column', item: record.name });
        continue;
      }
      const target = database.map.field(id);
      // The other database never had this earlier version of the column.
      if (!target && !currentFields.has(id)) continue;
      if (!target) {
        notes.push({
          code: fit?.match.openColumns.has(id)
            ? 'column-ambiguous'
            : 'column-not-here',
          item: record.name,
          detail: field.name,
        });
        continue;
      }
      const mapped = mapValue(field, value, database.map);
      if (mapped.value) {
        values[target] = mapped.value;
        if (optionsOf(field).length > 0)
          [mapped.value.value].flat().forEach((option) => {
            if (typeof option === 'string') usedOptions.add(option);
          });
      }
      if (mapped.lost.length === 0) continue;
      const isPerson = field.type === 'collaborator';
      const lostNames = () =>
        mapped.lost
          .map((lost) => (isPerson ? personNames : names).get(lost) || lost)
          .join(', ');
      if (!database.companion) {
        const options = optionsOf(field);
        if (options.length === 0) {
          notes.push({
            code: isPerson ? 'person-left-out' : 'record-left-out',
            item: record.name,
            detail: `${field.name}: ${lostNames()}`,
            count: mapped.lost.length,
          });
          continue;
        }
        for (const code of ['option-not-here', 'option-ambiguous'] as const) {
          const lost = mapped.lost.filter(
            (id) =>
              !!fit?.match.openOptions.has(id) === (code === 'option-ambiguous')
          );
          if (lost.length === 0) continue;
          const optionNames = lost.map(
            (id) => options.find((option) => option.id === id)?.name ?? id
          );
          notes.push({
            code,
            item: record.name,
            detail: `${field.name}: ${optionNames.join(', ')}`,
            count: lost.length,
          });
        }
        continue;
      }
      if (!isPerson && field.type !== 'relation') {
        notes.push({
          code: 'unsupported-value',
          item: record.name,
          detail: field.name,
        });
        continue;
      }
      values[database.companion(field)] = {
        type: 'text',
        value: lostNames(),
      };
      notes.push({
        code: isPerson ? 'person-not-linked' : 'record-not-linked',
        item: record.name,
        detail: field.name,
        count: mapped.lost.length,
      });
    }
    return values;
  };

  // Rows come first, because they decide which extra columns there are.
  const recordValues = new Map(
    manifest.nodes.flatMap((item) =>
      item.kind === 'record' ? [[item.id, planValues(item)] as const] : []
    )
  );

  const planViews = (database: TransferDatabase): PlannedItem['views'] => {
    const { map } = databases.get(database.id)!;
    const id = nodeIds.get(database.id)!;
    const views = database.views.map((source) => {
      const { view, changedFilters } = mapView(source, map, newId);
      if (changedFilters > 0)
        notes.push({
          code: 'filter-changed',
          item: database.name,
          detail: source.name,
          count: changedFilters,
        });
      return {
        id: viewIds.get(source.id)!,
        attributes: {
          ...view,
          type: 'database_view' as const,
          parentId: id,
          metadata: { [TRANSFER_ORIGIN_KEY]: source.id },
        },
      };
    });
    // Without a tab of its own a database opens empty.
    if (views.every(({ attributes }) => attributes.inline))
      views.push({
        id: newId(IdType.DatabaseView, `${database.id}:default`),
        attributes: {
          type: 'database_view',
          parentId: id,
          name: 'Default',
          layout: 'table',
          index: 'a0',
          metadata: {},
        } as (typeof views)[number]['attributes'],
      });
    return views;
  };

  const planBody =
    (
      item: Extract<TransferNode, { kind: 'page' | 'record' }>,
      body: NonNullable<typeof item.body>
    ): NonNullable<PlannedItem['buildBody']> =>
    (fileIds) => {
      const targetId = nodeIds.get(item.id)!;
      const mapped = mapBody(body, {
        source: manifest.source,
        sourceHasNoAddress: options.sourceHasNoAddress,
        workspaceId,
        sourceId: item.id,
        targetId,
        imported,
        existing: (id) => existing.has(id),
        view: (id) => viewIds.get(id) ?? null,
        file: (id) => fileIds.get(id) ?? null,
        blockIds,
        nameOf: (id) => names.get(id),
        fileName: (id) => fileNames.get(id),
        personName: (id) => personNames.get(id),
      });
      return {
        blocks: mapped.blocks,
        notes: mapped.notes.map((note) => ({ ...note, item: item.name })),
      };
    };

  const planSpace = (source: TransferSpace): PlannedSpace => {
    if (!options.ownerId) throw new Error('Nobody could open the spaces.');
    const id = nodeIds.get(source.id)!;
    // What it says about a page that is not in the file means nothing there.
    const children = source.children.flatMap(({ id, index, archived }) => {
      const child = imported(id);
      return child
        ? [
            {
              id: child,
              ...(index && { index }),
              ...(archived && { archived }),
            },
          ]
        : [];
    });
    const references = (source.pageReferences ?? []).flatMap(
      (id) => imported(id) ?? []
    );
    return {
      id,
      source,
      attributes: {
        type: 'space',
        name: source.name,
        metadata: { [TRANSFER_ORIGIN_KEY]: source.id },
        visibility: 'private',
        collaborators: { [options.ownerId]: 'admin' },
        ...(isKnownAvatar(source.avatar) && { avatar: source.avatar }),
        ...(source.description && { description: source.description }),
        ...(source.tags && { tags: source.tags }),
        ...(children.length > 0 && {
          children: Object.fromEntries(children.map((c) => [c.id, c])),
        }),
        ...(references.length > 0 && {
          pageReferences: Object.fromEntries(
            references.map((id) => [id, true as const])
          ),
        }),
      },
    };
  };
  const plannedSpaces = spaces.map(planSpace);

  const created = manifest.nodes.filter((item) => !isInto(item.id));
  const items = created.map((item): PlannedItem => {
    const id = nodeIds.get(item.id)!;
    const parent = item.parentId ? nodeIds.get(item.parentId)! : parentId;
    const base = {
      name: item.name,
      parentId: parent,
      metadata: { [TRANSFER_ORIGIN_KEY]: item.id },
      ...(isKnownAvatar(item.avatar) && { avatar: item.avatar }),
    };
    const planned = {
      id,
      parentId: parent,
      source: item,
      views: [],
      files: files.get(item.id) ?? [],
      buildBody: 'body' in item && item.body ? planBody(item, item.body) : null,
    };
    switch (item.kind) {
      case 'page':
        return {
          ...planned,
          attributes: {
            type: 'page',
            ...base,
            ...(item.locked && { locked: true }),
          },
        };
      case 'folder':
        return { ...planned, attributes: { type: 'folder', ...base } };
      case 'record':
        return {
          ...planned,
          attributes: {
            type: 'record',
            ...base,
            databaseId: parent,
            fields: recordValues.get(item.id)!,
          },
        };
      case 'database': {
        const { fields } = databases.get(item.id)!;
        for (const field of item.fields)
          if (
            field.type === 'relation' &&
            field.databaseId &&
            !node(field.databaseId)
          )
            notes.push({
              code: 'relation-without-database',
              item: item.name,
              detail: field.name,
            });
        return {
          ...planned,
          views: planViews(item),
          attributes: {
            type: 'database',
            ...base,
            fields,
            ...(item.nameField && { nameField: { name: item.nameField } }),
            ...(item.locked && { locked: true }),
          },
        };
      }
    }
  });

  if (!into || !fit) return { spaces: plannedSpaces, items, notes };
  const { added, match, differs } = fit;
  return {
    spaces: plannedSpaces,
    items,
    notes,
    into: {
      databaseId: into.id,
      // An option no row uses is of no use to the database it would join.
      options: Object.fromEntries(
        Object.entries(added).flatMap(([id, options]) => {
          const used = options.filter((option) => usedOptions.has(option.id));
          return used.length > 0 ? [[id, used]] : [];
        })
      ),
      fields: into.fields,
      ambiguous: describeOpen(manifest, into.fields, match),
      differs,
    },
  };
};

const describeOpen = (
  { nodes: [database, ...nodes] }: TransferManifest,
  fields: Record<string, FieldAttributes>,
  match: ColumnMatch
): AmbiguousColumn[] => {
  if (database?.kind !== 'database') return [];
  const inOrder = (columns: FieldAttributes[]) =>
    [...columns].sort((a, b) => compareString(a.index, b.index));
  const theirs = inOrder(database.fields);
  const mine = inOrder(Object.values(fields));
  return theirs.flatMap((field, position) => {
    const candidates = match.openColumns.get(field.id);
    if (!candidates) return [];
    const values = nodes.flatMap((node) =>
      node.kind === 'record' && node.parentId === database.id
        ? (node.values[field.id] ?? [])
        : []
    );
    const example = values.find(({ type }) =>
      ['text', 'number'].includes(type)
    )?.value;
    return [
      {
        id: field.id,
        name: field.name,
        position: position + 1,
        candidates: candidates.map((target) => ({
          id: target.id,
          name: target.name,
          position: mine.indexOf(target) + 1,
        })),
        chosen: match.columns.get(field.id) ?? null,
        rows: values.length,
        ...(example !== undefined && { example: String(example).slice(0, 40) }),
      },
    ];
  });
};

const isKnownAvatar = (avatar: string | null | undefined) =>
  !!avatar &&
  [IdType.EmojiSkin, IdType.Icon, IdType.Avatar].includes(getIdType(avatar));

/** What the bodies will lose, if every attachment arrives. */
export const previewBodies = (plan: TransferPlan): ImportNote[] =>
  plan.items.flatMap((item) =>
    item.buildBody
      ? item.buildBody(new Map(item.files.map((file) => [file.id, file.id])))
          .notes
      : []
  );
