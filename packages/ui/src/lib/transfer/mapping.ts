import { boardColumnOrderKey } from '@colanode/client/lib';
import {
  EditorNodeTypes,
  IdType,
  readContainerImage,
  SpecialId,
  type Block,
  type BlockLeaf,
  type DatabaseViewFieldFilterAttributes,
  type DatabaseViewFilterAttributes,
  type FieldAttributes,
  type FieldValue,
} from '@colanode/core';

import type { TransferBlock, TransferView } from './format';
import type { NewId } from './ids';

/** Gives the id something has at the destination, or null when it has none. */
export type Resolve = (id: string) => string | null;

const personFields = new Set(['collaborator', 'created_by', 'updated_by']);

/** Reads the ids a value of this column stands for, whichever way it is kept. */
const valueIds = (value: FieldValue['value']) =>
  Array.isArray(value)
    ? value.filter(Boolean)
    : typeof value === 'string' && value
      ? [value]
      : [];

const expectedValueType: Partial<Record<FieldAttributes['type'], string[]>> = {
  boolean: ['boolean'],
  number: ['number'],
  date: ['string'],
  email: ['string', 'text'],
  phone: ['string', 'text'],
  url: ['string', 'text'],
  text: ['text', 'string'],
  select: ['string', 'string_array'],
  multi_select: ['string_array', 'string'],
  collaborator: ['string_array', 'string'],
  relation: ['string_array', 'string'],
};

/** Whether the application stores such a value in such a column. */
export const fitsField = (field: FieldAttributes, value: FieldValue) =>
  expectedValueType[field.type]?.includes(value.type) ?? false;

export type DatabaseMap = {
  /** Columns by the id they have in the file. */
  fields: Map<string, FieldAttributes>;
  field: Resolve;
  option: Resolve;
  node: Resolve;
  person: Resolve;
};

export type MappedValue = {
  value: FieldValue | null;
  /** The ids that lead nowhere at the destination. */
  lost: string[];
};

export const mapValue = (
  field: FieldAttributes,
  value: FieldValue,
  map: Pick<DatabaseMap, 'option' | 'node' | 'person'>
): MappedValue => {
  const resolve =
    field.type === 'select' || field.type === 'multi_select'
      ? map.option
      : field.type === 'relation'
        ? map.node
        : field.type === 'collaborator'
          ? map.person
          : null;
  if (!resolve) return { value, lost: [] };

  const found: string[] = [];
  const lost: string[] = [];
  for (const id of new Set(valueIds(value.value))) {
    const target = resolve(id);
    if (target) found.push(target);
    else lost.push(id);
  }
  if (found.length === 0) return { value: null, lost };
  return {
    value:
      value.type === 'string_array'
        ? { type: 'string_array', value: [...new Set(found)] }
        : { type: 'string', value: found[0]! },
    lost,
  };
};

/** The person or record ids a filter of this column names. */
export const filterReferences = (
  field: FieldAttributes | undefined,
  filter: DatabaseViewFieldFilterAttributes
) => {
  const ids = Array.isArray(filter.value)
    ? filter.value
    : typeof filter.value === 'string'
      ? [filter.value]
      : [];
  if (!field) return { people: [], nodes: [] };
  return {
    people: personFields.has(field.type) ? ids : [],
    nodes: field.type === 'relation' ? ids : [],
  };
};

const optionResolver = (field: FieldAttributes, map: DatabaseMap) =>
  field.type === 'select' || field.type === 'multi_select'
    ? map.option
    : personFields.has(field.type)
      ? map.person
      : field.type === 'relation'
        ? map.node
        : null;

export type MappedView = {
  view: Omit<TransferView, 'id' | 'originId'>;
  /** Filters that lost a value or had to go, and with it show more rows. */
  changedFilters: number;
};

/** Rewrites every id a view holds. What points at nothing is left out. */
export const mapView = (
  source: TransferView,
  map: DatabaseMap,
  newId: NewId
): MappedView => {
  const { id: _id, originId: _originId, ...view } = source;
  let changedFilters = 0;
  const fieldId = (id: string) => (id === SpecialId.Name ? id : map.field(id));
  const nodes = (ids: readonly string[]) =>
    ids.flatMap((id) => map.node(id) ?? []);

  const mapFilter = (
    filter: DatabaseViewFieldFilterAttributes
  ): DatabaseViewFieldFilterAttributes | null => {
    const target = fieldId(filter.fieldId);
    if (!target) return null;
    const mapped = {
      ...filter,
      id: newId(IdType.ViewFilter, `${source.id}:${filter.id}`),
      fieldId: target,
    };
    const field = map.fields.get(filter.fieldId);
    const resolve = field && optionResolver(field, map);
    if (!resolve || filter.value == null) return mapped;
    const isList = Array.isArray(filter.value);
    if (!isList && typeof filter.value !== 'string') return mapped;
    const ids = isList ? (filter.value as string[]) : [String(filter.value)];
    if (ids.length === 0) return mapped;
    const found = ids.flatMap((id) => resolve(id) ?? []);
    if (found.length < ids.length) changedFilters++;
    if (found.length === 0) return null;
    return { ...mapped, value: isList ? found : found[0]! };
  };

  const filters: Record<string, DatabaseViewFilterAttributes> = {};
  for (const filter of Object.values(view.filters ?? {})) {
    if (filter.type === 'group') {
      const children = filter.filters.flatMap(
        (child) => mapFilter(child) ?? []
      );
      if (children.length === 0 && filter.filters.length > 0) continue;
      const id = newId(IdType.ViewFilter, `${source.id}:${filter.id}`);
      filters[id] = { ...filter, id, filters: children };
      continue;
    }
    const mapped = mapFilter(filter);
    if (mapped) filters[mapped.id] = mapped;
  }

  const boardOrder: Record<string, string[]> = {};
  for (const [key, ids] of Object.entries(view.boardCardOrder ?? {})) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') continue;
    const target = map.field(parsed[0]);
    const field = map.fields.get(parsed[0]);
    if (!target || !field) continue;
    let column: string | null = null;
    if (typeof parsed[1] === 'string') {
      const resolve = optionResolver(field, map);
      column = resolve ? resolve(parsed[1]) : parsed[1];
      if (column === null) continue;
    } else if (parsed[1] !== null) continue;
    boardOrder[boardColumnOrderKey(target, column)] = nodes(ids);
  }

  const entries = <T extends { id: string }>(
    items: Record<string, T> | null | undefined,
    convert: (item: T) => T | null
  ) =>
    items &&
    Object.fromEntries(
      Object.values(items).flatMap((item) => {
        const converted = convert(item);
        return converted ? [[converted.id, converted]] : [];
      })
    );

  const optionalField = (id: string | null | undefined) =>
    id ? map.field(id) : id;

  return {
    changedFilters,
    view: {
      ...view,
      ...(view.fields && {
        fields: entries(view.fields, (field) => {
          const id = fieldId(field.id);
          return id ? { ...field, id } : null;
        }),
      }),
      ...(view.filters && { filters }),
      ...(view.sorts && {
        sorts: entries(view.sorts, (sort) => {
          const target = fieldId(sort.fieldId);
          return target
            ? {
                ...sort,
                id: newId(IdType.ViewSort, `${source.id}:${sort.id}`),
                fieldId: target,
              }
            : null;
        }),
      }),
      ...(view.groupBy && { groupBy: map.field(view.groupBy) }),
      ...(view.manualRowOrder && {
        manualRowOrder: nodes(view.manualRowOrder),
      }),
      ...(view.recordIds && { recordIds: nodes(view.recordIds) }),
      ...(view.boardCardOrder && { boardCardOrder: boardOrder }),
      ...(view.timeline && {
        timeline: {
          ...view.timeline,
          startFieldId: optionalField(view.timeline.startFieldId),
          endFieldId: optionalField(view.timeline.endFieldId),
        },
      }),
      ...(view.canvas && {
        canvas: {
          ...(view.canvas.positions && {
            positions: Object.fromEntries(
              Object.entries(view.canvas.positions).flatMap(
                ([id, position]) => {
                  const target = map.node(id);
                  return target ? [[target, position]] : [];
                }
              )
            ),
          }),
          ...(view.canvas.connections && {
            connections: Object.fromEntries(
              Object.entries(view.canvas.connections).flatMap(([key, edge]) => {
                const from = map.node(edge.source);
                const to = map.node(edge.target);
                return from && to && from !== to
                  ? [
                      [
                        newId(IdType.Node, `${source.id}:${key}`),
                        { ...edge, source: from, target: to },
                      ],
                    ]
                  : [];
              })
            ),
          }),
        },
      }),
    },
  };
};

export type SourceAddress = { origin: string; workspaceId: string };

/** The page a link leads to when it leads into the source workspace. */
export const readSourceLink = (href: string, source: SourceAddress) => {
  let url: URL;
  try {
    url = new URL(href, source.origin);
  } catch {
    return null;
  }
  if (url.origin !== source.origin) return null;
  const [workspaceId, ...path] = url.pathname.split('/').filter(Boolean);
  const id = path.at(-1);
  if (workspaceId !== source.workspaceId || !id || !/^[a-z0-9]+$/i.test(id))
    return null;
  const block = /^#block=([^&]+)$/.exec(url.hash)?.[1];
  return { id, shared: path.length === 2 && path[0] === 'shared', block, url };
};

const linkProtocols = new Set(['http:', 'https:', 'mailto:', 'tel:']);
const isSafeLink = (href: string) => {
  try {
    return linkProtocols.has(
      new URL(href, 'https://relative.invalid').protocol
    );
  } catch {
    return false;
  }
};

/** Blocks whose id is the id of the node they show. */
const nodeBlocks = new Set<string>([
  EditorNodeTypes.Page,
  EditorNodeTypes.Folder,
]);
const isDatabase = (block: Pick<TransferBlock, 'type'>) =>
  block.type === 'database';
const linkedDatabaseId = (block: Pick<TransferBlock, 'attrs'>) =>
  typeof block.attrs?.sourceDatabaseId === 'string' &&
  block.attrs.sourceDatabaseId
    ? block.attrs.sourceDatabaseId
    : null;

/** The uploaded image a container shows as its icon. */
export const readBlockIcon = ({
  type,
  attrs,
}: Pick<TransferBlock, 'type' | 'attrs'>) =>
  type === EditorNodeTypes.Blockquote && attrs?.container === true
    ? readContainerImage(attrs.icon)
    : null;

/** Everything a body refers to by id, apart from its own attachments. */
export const bodyReferences = (
  blocks: readonly TransferBlock[],
  source: SourceAddress
) => {
  const nodes = new Set<string>();
  const views = new Set<string>();
  const files: string[] = [];
  let unfinishedUploads = 0;
  for (const block of blocks) {
    if (block.type === EditorNodeTypes.File) files.push(block.id);
    else if (block.type === EditorNodeTypes.TempFile) unfinishedUploads++;
    else if (isDatabase(block)) {
      nodes.add(linkedDatabaseId(block) ?? block.id);
      if (typeof block.attrs?.sourceViewId === 'string')
        views.add(block.attrs.sourceViewId);
    } else if (nodeBlocks.has(block.type)) nodes.add(block.id);
    for (const leaf of block.content ?? [])
      for (const mark of leaf.marks ?? []) {
        if (mark.type !== 'link' || typeof mark.attrs?.href !== 'string')
          continue;
        const link = readSourceLink(mark.attrs.href, source);
        if (link) nodes.add(link.id);
      }
  }
  return { nodes, views, files, unfinishedUploads };
};

/** Gives every block of a body the id it will have at the destination. */
export const planBlockIds = (
  nodeId: string,
  blocks: readonly TransferBlock[],
  node: Resolve,
  newId: NewId
) => {
  const ids = new Map<string, string>();
  for (const block of blocks) {
    const showsNode =
      nodeBlocks.has(block.type) ||
      (isDatabase(block) && !linkedDatabaseId(block));
    ids.set(
      block.id,
      (showsNode && node(block.id)) ||
        newId(IdType.Block, `${nodeId}:${block.id}`)
    );
  }
  return ids;
};

export type BodyNote =
  | 'link-outside'
  | 'link-unsafe'
  | 'page-outside'
  | 'database-outside'
  | 'view-missing'
  | 'file-missing'
  | 'mention-as-text';

export type BodyMap = {
  source: SourceAddress;
  /** Set when nobody can open the address of the source. */
  sourceHasNoAddress?: boolean;
  workspaceId: string;
  sourceId: string;
  targetId: string;
  /** New ids of the nodes in the file. */
  imported: Resolve;
  /** Whether this id can already be read at the destination. */
  existing: (id: string) => boolean;
  view: Resolve;
  /** New ids of the attachments that arrived. */
  file: Resolve;
  /** New block ids of every body, by the source id of the page. */
  blockIds: ReadonlyMap<string, ReadonlyMap<string, string>>;
  nameOf: (id: string) => string | undefined;
  fileName: (id: string) => string | undefined;
  personName: (id: string) => string | undefined;
};

export const mapBody = (
  source: readonly TransferBlock[],
  map: BodyMap
): {
  blocks: Record<string, Block>;
  notes: { code: BodyNote; detail?: string }[];
} => {
  const notes: { code: BodyNote; detail?: string }[] = [];
  const ids = map.blockIds.get(map.sourceId)!;
  const address = (id: string) =>
    map.existing(id)
      ? `/${map.workspaceId}/${id}`
      : map.sourceHasNoAddress
        ? undefined
        : `${map.source.origin}/${map.source.workspaceId}/${id}`;

  const mapHref = (href: string): string | null => {
    if (!isSafeLink(href)) {
      notes.push({ code: 'link-unsafe', detail: href.slice(0, 200) });
      return null;
    }
    const link = readSourceLink(href, map.source);
    if (!link) return href;
    const target = map.imported(link.id);
    if (target) {
      const block =
        link.block &&
        (map.blockIds.get(link.id)?.get(link.block) ?? link.block);
      return `/${map.workspaceId}/${link.shared ? 'shared/' : ''}${target}${block ? `#block=${block}` : ''}`;
    }
    if (map.existing(link.id)) return href;
    notes.push({ code: 'link-outside', detail: map.nameOf(link.id) });
    return map.sourceHasNoAddress ? null : link.url.href;
  };

  const mapLeaf = (leaf: BlockLeaf): BlockLeaf => {
    // A page has no mentions of its own, and one that got into the file would
    // keep the editor from opening the page.
    if (leaf.type === 'mention') {
      const name = map.personName(String(leaf.attrs?.target)) ?? 'unknown';
      notes.push({ code: 'mention-as-text', detail: name });
      return { type: 'text', text: `@${name}` };
    }
    if (!leaf.marks) return structuredClone(leaf);
    const { marks, ...copy } = structuredClone(leaf);
    return {
      ...copy,
      marks: marks!.flatMap((mark) => {
        if (mark.type !== 'link') return [mark];
        const href = mapHref(String(mark.attrs?.href ?? ''));
        return href === null
          ? []
          : [{ ...mark, attrs: { ...mark.attrs, href } }];
      }),
    };
  };

  const note = (
    block: TransferBlock,
    text: string,
    href?: string
  ): Omit<Block, 'id' | 'parentId'> => ({
    type: EditorNodeTypes.Paragraph,
    index: block.index,
    ...(block.attrs?.indent && { attrs: { indent: block.attrs.indent } }),
    content: [
      {
        type: 'text',
        text,
        ...(href && { marks: [{ type: 'link', attrs: { href } }] }),
      },
    ],
  });

  const convert = (block: TransferBlock): Omit<Block, 'id' | 'parentId'> => {
    const { id: _id, parentId: _parentId, ...rest } = block;
    if (
      block.type === EditorNodeTypes.File ||
      block.type === EditorNodeTypes.TempFile
    ) {
      if (block.type === EditorNodeTypes.File && map.file(block.id))
        return structuredClone(rest);
      const name = map.fileName(block.id);
      notes.push({ code: 'file-missing', detail: name });
      return note(
        block,
        name ? `Attachment not included: ${name}` : 'Attachment not included'
      );
    }
    if (nodeBlocks.has(block.type)) {
      if (map.imported(block.id)) return structuredClone(rest);
      const name = map.nameOf(block.id) || 'Untitled page';
      if (!map.existing(block.id))
        notes.push({ code: 'page-outside', detail: name });
      return note(block, name, address(block.id));
    }
    if (isDatabase(block)) {
      const linked = linkedDatabaseId(block);
      const databaseId = linked ?? block.id;
      const target =
        map.imported(databaseId) ??
        (map.existing(databaseId) ? databaseId : null);
      if (!target) {
        const name = map.nameOf(databaseId) || 'Untitled database';
        notes.push({ code: 'database-outside', detail: name });
        return note(
          block,
          `Database not included: ${name}`,
          address(databaseId)
        );
      }
      // The database itself stays where it is; this shows it from here.
      if (!linked && !map.imported(databaseId))
        return {
          ...structuredClone(rest),
          attrs: { ...rest.attrs, inline: true, sourceDatabaseId: target },
        };
      if (!linked) return structuredClone(rest);
      const { sourceViewId, ...attrs } = rest.attrs ?? {};
      const view =
        typeof sourceViewId === 'string' && sourceViewId
          ? (map.view(sourceViewId) ??
            (target === databaseId ? sourceViewId : null))
          : null;
      if (sourceViewId && !view)
        notes.push({ code: 'view-missing', detail: map.nameOf(databaseId) });
      return {
        ...structuredClone(rest),
        attrs: {
          ...attrs,
          sourceDatabaseId: target,
          ...(view && { sourceViewId: view }),
        },
      };
    }
    return {
      ...structuredClone(rest),
      ...(block.content && { content: block.content.map(mapLeaf) }),
    };
  };

  const blocks: Record<string, Block> = {};
  for (const block of source) {
    const id =
      (block.type === EditorNodeTypes.File && map.file(block.id)) ||
      ids.get(block.id)!;
    blocks[id] = {
      ...convert(block),
      id,
      parentId:
        block.parentId === map.sourceId
          ? map.targetId
          : ids.get(block.parentId)!,
    };
  }
  return { blocks, notes };
};
