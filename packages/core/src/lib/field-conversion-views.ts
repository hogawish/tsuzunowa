// What a change of a column's type does to the views that use the column.
import {
  isConvertibleField,
  type ConvertibleField,
} from '@colanode/core/lib/field-conversion';
import { mapFormulaFields } from '@colanode/core/lib/formulas';
import {
  getDatabaseViewLayout,
  type DatabaseViewAttributes,
  type DatabaseViewFieldFilterAttributes,
  type DatabaseViewFilterAttributes,
} from '@colanode/core/registry/nodes/database-view';
import type {
  FieldAttributes,
  FieldType,
} from '@colanode/core/registry/nodes/field';

/** The filter for rows whose original could not be converted. */
export const notConvertedOperator = 'is_not_converted';

type Column = Pick<ConvertibleField, 'id' | 'type'>;
export type ViewLoss = 'filter' | 'group' | 'calendar' | 'timeline';

const isText = (type: FieldType) =>
  type === 'text' || type === 'url' || type === 'email' || type === 'phone';
const isSelect = (type: FieldType) =>
  type === 'select' || type === 'multi_select';

const renameKey = <T>(record: Record<string, T>, from: string, to: string) =>
  Object.fromEntries(
    Object.entries(record).map(([key, value]) => [
      key === from ? to : key,
      value,
    ])
  );

/** The filter for the new type, or null when it would no longer make sense. */
const adaptFilter = (
  filter: DatabaseViewFieldFilterAttributes,
  from: Column,
  to: Column
): DatabaseViewFieldFilterAttributes | null => {
  const emptiness =
    filter.operator === 'is_empty' || filter.operator === 'is_not_empty';
  const carried =
    from.type === to.type ||
    filter.operator === notConvertedOperator ||
    (emptiness
      ? to.type !== 'boolean'
      : (isText(from.type) && isText(to.type)) ||
        (isSelect(from.type) && isSelect(to.type)));
  if (!carried) return null;
  // Older versions saved `equals`, which means one thing on a text column and
  // another on the rest.
  const operator =
    filter.operator === 'equals' && isText(from.type)
      ? from.type === 'text'
        ? 'contains'
        : 'is_equal_to'
      : filter.operator;
  return { ...filter, operator, fieldId: to.id };
};

/**
 * Filters pointed at the new column. One that no longer makes sense keeps the
 * old ID: a filter on a column that is not there is passed over, and it works
 * again when the column goes back to its type.
 */
export const adaptFilters = (
  filters: Record<string, DatabaseViewFilterAttributes>,
  from: Column,
  to: Column
) => {
  let lost = false;
  const adapt = (filter: DatabaseViewFieldFilterAttributes) => {
    if (filter.fieldId !== from.id) return filter;
    const adapted = adaptFilter(filter, from, to);
    if (!adapted) lost = true;
    return adapted ?? filter;
  };
  const adapted = Object.fromEntries(
    Object.entries(filters).map(([id, filter]) => [
      id,
      filter.type === 'group'
        ? { ...filter, filters: filter.filters.map(adapt) }
        : adapt(filter),
    ])
  );
  return { filters: adapted, lost };
};

export const adaptView = (
  view: DatabaseViewAttributes,
  from: Column,
  to: Column
): { view: DatabaseViewAttributes; lost: ViewLoss[] } => {
  if (from.id === to.id) return { view, lost: [] };
  const lost: ViewLoss[] = [];
  const next = { ...view };
  const layout = getDatabaseViewLayout(view);

  const settings = view.fields?.[from.id];
  if (view.fields && settings) {
    next.fields = {
      ...view.fields,
      [to.id]: { ...view.fields[to.id], ...settings, id: to.id },
    };
    delete next.fields[from.id];
  }
  if (view.sorts)
    next.sorts = Object.fromEntries(
      Object.entries(view.sorts).map(([id, sort]) => [
        id,
        sort.fieldId === from.id ? { ...sort, fieldId: to.id } : sort,
      ])
    );
  if (view.filters) {
    const adapted = adaptFilters(view.filters, from, to);
    next.filters = adapted.filters;
    if (adapted.lost) lost.push('filter');
  }
  if (view.groupBy === from.id) {
    if (layout === 'calendar' ? to.type === 'date' : isSelect(to.type))
      next.groupBy = to.id;
    else if (layout === 'calendar') lost.push('calendar');
    else if (layout === 'board') lost.push('group');
  }
  if (view.timeline) {
    const { startFieldId, endFieldId } = view.timeline;
    if (startFieldId === from.id || endFieldId === from.id) {
      if (to.type === 'date')
        next.timeline = {
          ...view.timeline,
          startFieldId: startFieldId === from.id ? to.id : startFieldId,
          endFieldId: endFieldId === from.id ? to.id : endFieldId,
        };
      else lost.push('timeline');
    }
  }
  if (view.boardCardOrder && isSelect(from.type) && isSelect(to.type)) {
    let order = view.boardCardOrder;
    for (const key of Object.keys(order)) {
      const [fieldId, column] = readOrderKey(key);
      if (fieldId === from.id)
        order = renameKey(order, key, JSON.stringify([to.id, column]));
    }
    next.boardCardOrder = order;
  }
  return { view: next, lost };
};

const readOrderKey = (key: string): unknown[] => {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/**
 * The view with everything that still points at an earlier version of a column
 * pointed at the column it has become, as far as the type allows it.
 */
export const adaptViewToField = (
  view: DatabaseViewAttributes,
  field: ConvertibleField
) => {
  const lost = new Set<ViewLoss>();
  for (const version of field.previous ?? []) {
    const adapted = adaptView(view, version, field);
    view = adapted.view;
    for (const loss of adapted.lost) lost.add(loss);
  }
  return { view, lost: [...lost] };
};

/** The same for filters kept outside a view, such as a person's own. */
export const adaptFiltersToFields = (
  filters: Record<string, DatabaseViewFilterAttributes>,
  fields: readonly FieldAttributes[]
) => {
  for (const field of fields) {
    if (!isConvertibleField(field)) continue;
    for (const version of field.previous ?? [])
      filters = adaptFilters(filters, version, field).filters;
  }
  return filters;
};

/** A view as an offline device or an older version of the app saved it. */
export const adaptLateView = (
  view: DatabaseViewAttributes,
  fields: Readonly<Record<string, FieldAttributes>>
) => {
  for (const field of Object.values(fields))
    if (isConvertibleField(field)) view = adaptViewToField(view, field).view;
  return view;
};

/**
 * Columns that name another column, such as a rollup or a formula, pointed at
 * its new ID.
 */
export const replaceFieldReferences = (
  fields: Readonly<Record<string, FieldAttributes>>,
  from: string,
  to: string
): Record<string, FieldAttributes> =>
  Object.fromEntries(
    Object.entries(fields).map(([id, field]) => {
      const changes = Object.entries(field).flatMap(([key, value]) => {
        if (key.endsWith('FieldId')) return value === from ? [[key, to]] : [];
        if (key !== 'expression' || typeof value !== 'string') return [];
        const expression = mapFormulaFields(value, (read) =>
          read === from ? to : read
        );
        return expression === value ? [] : [[key, expression]];
      });
      return [
        id,
        changes.length ? { ...field, ...Object.fromEntries(changes) } : field,
      ];
    })
  );

/**
 * The columns of a database after a device that had not seen a change of type
 * edited them. A definition replaces the one before it as a whole, so such an
 * edit can bring the old column back, or drop what the new one was before.
 */
export const adaptLateFields = (
  before: Readonly<Record<string, FieldAttributes>>,
  after: Readonly<Record<string, FieldAttributes>>
): Record<string, FieldAttributes> => {
  let fields = { ...after };
  for (const known of Object.values(before)) {
    if (!isConvertibleField(known) || !known.previous?.length) continue;
    const current = fields[known.id];
    if (!current || !isConvertibleField(current)) continue;
    const field = {
      ...current,
      previous: current.previous ?? known.previous,
    };
    for (const { id } of known.previous) {
      const back = fields[id];
      if (!back || before[id]) continue;
      delete fields[id];
      fields = replaceFieldReferences(fields, id, known.id);
      if (!('options' in back) || !back.options) continue;
      const { options } = back;
      field.previous = field.previous.map((version) =>
        version.id === id
          ? { ...version, options: { ...options, ...version.options } }
          : version
      );
      if (field.type === 'select' || field.type === 'multi_select')
        field.options = { ...options, ...field.options };
    }
    fields[known.id] = field;
    // A formula or a rollup made there names the column as it was.
    for (const { id } of known.previous)
      if (!fields[id]) fields = replaceFieldReferences(fields, id, known.id);
  }
  return fields;
};
