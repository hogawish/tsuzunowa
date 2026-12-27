import {
  buildRecordComparator,
  buildRecordFilter,
  compareString,
  getDatabaseViewLayout,
  type DatabaseViewAttributes,
  type DatabaseViewLayout,
  type FieldAttributes,
  type SortableRecord,
} from '@colanode/core';

export type SiteView = DatabaseViewAttributes & { id: string };

export type SiteBoardColumn = {
  /** The option or person the column stands for; null holds the rest. */
  value: string | null;
  recordIds: string[];
};

/** What one view gives away. Nothing outside it may reach the exported files. */
export type SelectedView = {
  id: string;
  name: string;
  layout: DatabaseViewLayout;
  /** The columns on show, in their order. */
  fields: { field: FieldAttributes; width: number | null }[];
  recordIds: string[];
  /**
   * Fields the place of a record tells: the column of a board, the day of a
   * calendar, the ends of a bar.
   */
  placedBy: FieldAttributes[];
  nameWidth: number | null;
  wrapCells: boolean;
  gallery?: {
    cover: 'none' | 'first-image' | 'page-cover';
    size: 'small' | 'medium' | 'large';
    aspect: 'contain' | 'cover';
    compact: boolean;
  };
  /** Set for a board that is grouped. */
  board?: { field: FieldAttributes; columns: SiteBoardColumn[] };
};

export type SelectedDatabase = {
  views: SelectedView[];
  /**
   * For every exported record, the fields its page may show: those a view
   * with that record in it shows. A record that is not here is not exported.
   */
  records: Map<string, Set<string>>;
};

type SelectInput = {
  fields: Record<string, FieldAttributes>;
  views: SiteView[];
  /** Only the records this person may read. */
  records: SortableRecord[];
  userId: string;
  /** The view an exported page embeds. Others marked inline are unreachable. */
  embeddedViewIds?: ReadonlySet<string>;
  /** Adds a table of every row and column, which the person has to ask for. */
  everything?: { name: string };
};

const boardGroupTypes = new Set<FieldAttributes['type']>([
  'select',
  'multi_select',
  'collaborator',
  'created_by',
]);

const findPlacingFields = (
  view: SiteView,
  layout: DatabaseViewLayout,
  fields: Record<string, FieldAttributes>
): FieldAttributes[] => {
  const group = view.groupBy ? fields[view.groupBy] : undefined;
  if (layout === 'calendar') return group ? [group] : [];
  if (layout === 'board')
    return group && boardGroupTypes.has(group.type) ? [group] : [];
  if (layout !== 'timeline') return [];
  const date = (id: string | null | undefined) =>
    id && fields[id]?.type === 'date' ? fields[id] : undefined;
  const start = date(view.timeline?.startFieldId);
  const end = date(view.timeline?.endFieldId);
  return start ? [start, ...(end && end !== start ? [end] : [])] : [];
};

const groupValues = (field: FieldAttributes, record: SortableRecord) => {
  if (field.type === 'created_by') return [record.createdBy];
  const value = record.fields[field.id]?.value;
  if (Array.isArray(value)) return value;
  return typeof value === 'string' ? [value] : [];
};

const selectBoard = (
  view: SiteView,
  field: FieldAttributes,
  records: SortableRecord[],
  fields: Record<string, FieldAttributes>
): SelectedView['board'] | undefined => {
  if (!boardGroupTypes.has(field.type)) return undefined;
  const hasOptions = field.type === 'select' || field.type === 'multi_select';

  const values = hasOptions
    ? Object.values(field.options ?? {})
        .sort((a, b) => compareString(a.index, b.index))
        .map(({ id }) => id)
    : [...new Set(records.flatMap((record) => groupValues(field, record)))];
  const inColumn = (value: string | null) => {
    const saved =
      view.boardCardOrder?.[
        // As boardColumnOrderKey writes it.
        JSON.stringify([field.id, value])
      ];
    const found = records.filter((record) => {
      const held = groupValues(field, record);
      return value === null ? held.length === 0 : held.includes(value);
    });
    // The records arrive in the order of the view; only an arranged column
    // departs from it.
    return saved?.length
      ? found.sort(
          buildRecordComparator(Object.values(view.sorts ?? {}), fields, saved)
        )
      : found;
  };
  return {
    field,
    columns: [...values, ...(field.type === 'created_by' ? [] : [null])].map(
      (value) => ({
        value,
        recordIds: inColumn(value).map(({ id }) => id),
      })
    ),
  };
};

const selectView = (
  view: SiteView,
  { fields, records, userId }: SelectInput
): SelectedView => {
  const layout = getDatabaseViewLayout(view);
  const sorts = Object.values(view.sorts ?? {});
  const chosen =
    view.recordIds && view.recordIdsEnabled !== false
      ? new Set(view.recordIds)
      : null;
  // Only a table can set its sorts aside for the saved order.
  const saved =
    view.manualSort && (layout === 'table' || !sorts.length)
      ? view.manualRowOrder
      : undefined;
  const matches = buildRecordFilter(
    Object.values(view.filters ?? {}),
    fields,
    userId
  );
  const shown = records
    .filter((record) => (!chosen || chosen.has(record.id)) && matches(record))
    .sort(buildRecordComparator(sorts, fields, saved));
  const group = view.groupBy ? fields[view.groupBy] : undefined;
  const board =
    layout === 'board' && group
      ? selectBoard(view, group, shown, fields)
      : undefined;
  const placedBy = findPlacingFields(view, layout, fields);
  // These layouts show no rows, only a prompt, until somebody picks a field.
  const needsPlace =
    layout === 'board' || layout === 'calendar' || layout === 'timeline';
  // A card whose option was deleted stands in no column of the board.
  const inBoard = board && new Set(board.columns.flatMap((c) => c.recordIds));

  return {
    id: view.id,
    name: view.name,
    layout,
    fields: Object.values(fields)
      .filter(
        // Only a table shows a column nobody has decided about. A canvas shows
        // two columns that depend on an order the server does not have, so
        // its cards carry the name alone.
        ({ id }) =>
          layout !== 'canvas' &&
          (view.fields?.[id]?.display ?? layout === 'table')
      )
      .sort((a, b) =>
        compareString(
          view.fields?.[a.id]?.index ?? a.index,
          view.fields?.[b.id]?.index ?? b.index
        )
      )
      .map((field) => ({
        field,
        width: view.fields?.[field.id]?.width ?? null,
      })),
    recordIds:
      needsPlace && !placedBy.length
        ? []
        : shown.map(({ id }) => id).filter((id) => !inBoard || inBoard.has(id)),
    placedBy,
    nameWidth: view.nameWidth ?? null,
    wrapCells: view.wrapCells === true,
    ...(layout === 'gallery' && {
      gallery: {
        cover: view.galleryCover ?? 'first-image',
        size: view.galleryCoverSize ?? 'medium',
        aspect: view.galleryCoverAspect ?? 'cover',
        compact: view.galleryCardLayout === 'compact',
      },
    }),
    ...(board && { board }),
  };
};

/**
 * Picks what an exported database shows, which is exactly what its views show.
 * It is the only way for a record or a field to get into the files.
 */
export const selectViews = (input: SelectInput): SelectedDatabase => {
  const views = input.views
    .filter((view) => !view.inline || input.embeddedViewIds?.has(view.id))
    .sort((a, b) => compareString(a.index, b.index))
    .map((view) => selectView(view, input));
  if (input.everything)
    views.push(
      selectView(
        {
          id: 'everything',
          type: 'database_view',
          parentId: '',
          layout: 'table',
          name: input.everything.name,
          index: '',
        },
        input
      )
    );

  const records: SelectedDatabase['records'] = new Map();
  for (const view of views) {
    const ids = view.fields.map(({ field }) => field.id);
    ids.push(...view.placedBy.map(({ id }) => id));
    for (const recordId of view.recordIds) {
      const shown = records.get(recordId) ?? new Set();
      for (const id of ids) shown.add(id);
      records.set(recordId, shown);
    }
  }
  return { views, records };
};
