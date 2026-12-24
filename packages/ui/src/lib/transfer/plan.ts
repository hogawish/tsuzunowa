import {
  compareString,
  generateFractionalIndex,
  generateId,
  getIdType,
  IdType,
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
} from '@colanode/core';

import { canOpenBody, flattenBody } from './document-schema';
import type {
  TransferDatabase,
  TransferFile,
  TransferManifest,
  TransferNode,
  TransferNoteCode,
} from './format';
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
  | 'body-flattened'
  | 'person-not-linked'
  | 'record-not-linked'
  | 'relation-without-database'
  | 'filter-changed'
  | 'column-not-here'
  | 'option-not-here'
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

export type TransferPlan = {
  items: PlannedItem[];
  notes: ImportNote[];
  /** The database the rows are added to, instead of making a new one. */
  into?: {
    databaseId: string;
    /** Options to add first, by the id of their column. */
    options: Record<string, SelectOptionAttributes[]>;
  };
};

export type IntoDatabase = {
  id: string;
  fields: Record<string, FieldAttributes>;
  /** Whether options its columns do not have may be added to them. */
  addOptions: boolean;
};

export type PlanOptions = {
  parentId: string;
  workspaceId: string;
  /** The person at the destination for each person in the file, if any. */
  people: ReadonlyMap<string, string | null>;
  /** Ids outside the file that this person can read at the destination. */
  existing: ReadonlySet<string>;
  /** Adds the rows of the file to this database. */
  into?: IntoDatabase;
};

const idTypes = {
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

const planDatabase = (
  database: TransferDatabase,
  resolve: Pick<DatabaseMap, 'node' | 'person'>
): PlannedDatabase => {
  const fieldIds = new Map<string, string>();
  const optionIds = new Map<string, string>();
  const fields: Record<string, FieldAttributes> = {};
  for (const field of database.fields) {
    const id = generateId(IdType.Field);
    fieldIds.set(field.id, id);
    const mapped = { ...field, id };
    if (mapped.type === 'select' || mapped.type === 'multi_select') {
      if (mapped.options)
        mapped.options = Object.fromEntries(
          Object.values(mapped.options)
            .sort((a, b) => compareString(a.index, b.index))
            .map((option) => {
              const optionId = generateId(IdType.SelectOption);
              optionIds.set(option.id, optionId);
              return [optionId, { ...option, id: optionId }];
            })
        );
    } else if (mapped.type === 'relation' && mapped.databaseId)
      mapped.databaseId = resolve.node(mapped.databaseId);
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
      fields: new Map(database.fields.map((field) => [field.id, field])),
      field: (id) => fieldIds.get(id) ?? null,
      option: (id) => optionIds.get(id) ?? null,
      ...resolve,
    },
    companion: (field) => {
      const known = companions.get(field.id);
      if (known) return known;
      const id = generateId(IdType.Field);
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

const optionsOf = (field: FieldAttributes) =>
  (field.type === 'select' || field.type === 'multi_select') && field.options
    ? Object.values(field.options).sort((a, b) =>
        compareString(a.index, b.index)
      )
    : [];

const sameName = (a: string, b: string) => a.trim() === b.trim();

/**
 * Fits the columns of the file to those of a database that is already there:
 * the same name and type, and for a relation the same database behind it.
 */
const fitDatabase = (
  database: TransferDatabase,
  into: IntoDatabase,
  resolve: Pick<DatabaseMap, 'node' | 'person'>
) => {
  const fieldIds = new Map<string, string>();
  const optionIds = new Map<string, string>();
  const added: Record<string, SelectOptionAttributes[]> = {};
  const targets = Object.values(into.fields).sort((a, b) =>
    compareString(a.index, b.index)
  );
  const taken = new Set<string>();
  for (const field of database.fields) {
    const target = targets.find(
      (other) =>
        !taken.has(other.id) &&
        other.type === field.type &&
        sameName(other.name, field.name) &&
        (field.type !== 'relation' ||
          other.type !== 'relation' ||
          (!!field.databaseId &&
            resolve.node(field.databaseId) === other.databaseId))
    );
    if (!target) continue;
    taken.add(target.id);
    fieldIds.set(field.id, target.id);

    const options = optionsOf(target);
    for (const option of optionsOf(field)) {
      const known = options.find((other) => sameName(other.name, option.name));
      if (known) optionIds.set(option.id, known.id);
      else if (into.addOptions) {
        const created = {
          ...option,
          id: generateId(IdType.SelectOption),
          index: generateFractionalIndex(options.at(-1)?.index ?? null, null),
        };
        options.push(created);
        optionIds.set(option.id, created.id);
        (added[target.id] ??= []).push(created);
      }
    }
  }
  const planned: PlannedDatabase = {
    fields: into.fields,
    map: {
      fields: new Map(database.fields.map((field) => [field.id, field])),
      field: (id) => fieldIds.get(id) ?? null,
      option: (id) => optionIds.get(id) ?? null,
      ...resolve,
    },
    companion: null,
  };
  return { planned, added };
};

/** Gives everything its new id and rewrites what refers to it. */
export const planTransfer = (
  manifest: TransferManifest,
  options: PlanOptions
): TransferPlan => {
  const { parentId, workspaceId, people, existing, into } = options;
  const root = manifest.nodes[0]!;
  if (into && root.kind !== 'database')
    throw new Error(
      'This file holds a page, not the rows of a database. Import it from the menu of a page or Space.'
    );
  const isInto = (id: string) => !!into && id === root.id;
  // In the order of the file: the sidebar and unsorted tables order by id.
  const nodeIds = new Map(
    manifest.nodes.map((node) => [node.id, generateId(idTypes[node.kind])])
  );
  if (into) nodeIds.set(root.id, into.id);
  const viewIds = new Map(
    manifest.nodes.flatMap((node) =>
      node.kind === 'database' && !isInto(node.id)
        ? node.views.map(
            (view) => [view.id, generateId(IdType.DatabaseView)] as const
          )
        : []
    )
  );
  const imported = (id: string) => nodeIds.get(id) ?? null;
  const node = (id: string) => imported(id) ?? (existing.has(id) ? id : null);
  const person = (id: string) => people.get(id) ?? null;

  const names = new Map<string, string>([
    ...manifest.outside.map(({ id, name }) => [id, name] as const),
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
        ? [[item.id, planBlockIds(item.body, imported)] as const]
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
  let addedOptions: Record<string, SelectOptionAttributes[]> = {};
  for (const item of manifest.nodes) {
    if (item.kind !== 'database') continue;
    if (into && isInto(item.id)) {
      const { planned, added } = fitDatabase(item, into, { node, person });
      databases.set(item.id, planned);
      addedOptions = added;
    } else databases.set(item.id, planDatabase(item, { node, person }));
  }
  const usedOptions = new Set<string>();

  const planValues = (
    record: Extract<TransferNode, { kind: 'record' }>
  ): Record<string, FieldValue> => {
    const database = databases.get(record.parentId!)!;
    const values: Record<string, FieldValue> = {};
    for (const [id, value] of Object.entries(record.values)) {
      const field = database.map.fields.get(id);
      if (!field) {
        notes.push({ code: 'value-without-column', item: record.name });
        continue;
      }
      const target = database.map.field(id);
      if (!target) {
        notes.push({
          code: 'column-not-here',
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
        const isOption = options.length > 0;
        notes.push({
          code: isOption
            ? 'option-not-here'
            : isPerson
              ? 'person-left-out'
              : 'record-left-out',
          item: record.name,
          detail: `${field.name}: ${
            isOption
              ? mapped.lost
                  .map((id) => options.find((o) => o.id === id)?.name ?? id)
                  .join(', ')
              : lostNames()
          }`,
          count: mapped.lost.length,
        });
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
      const { view, changedFilters } = mapView(source, map);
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
        id: generateId(IdType.DatabaseView),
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
      const bodyNotes: ImportNote[] = mapped.notes.map((note) => ({
        ...note,
        item: item.name,
      }));
      if (canOpenBody(targetId, mapped.blocks))
        return { blocks: mapped.blocks, notes: bodyNotes };
      return {
        blocks: flattenBody(targetId, Object.values(mapped.blocks)),
        notes: [...bodyNotes, { code: 'body-flattened', item: item.name }],
      };
    };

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
        return { ...planned, attributes: { type: 'page', ...base } };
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

  if (!into) return { items, notes };
  return {
    items,
    notes,
    into: {
      databaseId: into.id,
      // An option no row uses is of no use to the database it would join.
      options: Object.fromEntries(
        Object.entries(addedOptions).flatMap(([id, added]) => {
          const used = added.filter((option) => usedOptions.has(option.id));
          return used.length > 0 ? [[id, used]] : [];
        })
      ),
    },
  };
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
