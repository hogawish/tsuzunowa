import {
  Calendar,
  ChartGantt,
  Columns,
  Images,
  List,
  type LucideIcon,
  Network,
  Table,
} from 'lucide-react';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import {
  type DatabaseViewLayout,
  type FieldAttributes,
  type FieldType,
  getDatabaseViewLayout,
} from '@colanode/core';
import { boardGroupFields } from '@colanode/ui/lib/board-drag';

interface DatabaseViewType {
  name: string;
  icon: LucideIcon;
  type: DatabaseViewLayout;
}

export const databaseViewTypes: DatabaseViewType[] = [
  { name: 'Canvas', icon: Network, type: 'canvas' },
  { name: 'Gallery', icon: Images, type: 'gallery' },
  { name: 'List', icon: List, type: 'list' },
  { name: 'Table', icon: Table, type: 'table' },
  { name: 'Board', icon: Columns, type: 'board' },
  { name: 'Calendar', icon: Calendar, type: 'calendar' },
  { name: 'Timeline', icon: ChartGantt, type: 'timeline' },
];

export const calendarGroupFields: FieldType[] = [
  'date',
  'created_at',
  'updated_at',
];

const typeName = (layout: DatabaseViewLayout) =>
  databaseViewTypes.find(({ type }) => type === layout)?.name;

type ViewTypeDraft = Pick<
  LocalDatabaseViewNode,
  'name' | 'layout' | 'timeline' | 'groupBy' | 'sorts' | 'manualSort'
>;

/**
 * Draws a view as another type. Its filters, sorts, properties and chosen rows
 * stay. A board, a calendar and a timeline need a property of the right kind,
 * so one is picked when the view does not name a suitable one yet.
 */
export const changeDatabaseViewType = (
  view: ViewTypeDraft,
  type: DatabaseViewLayout,
  fields: readonly FieldAttributes[]
) => {
  const current = getDatabaseViewLayout(view);
  if (current === type) return;

  const groupField = fields.find(({ id }) => id === view.groupBy);
  const first = (types: FieldType[]) => {
    for (const fieldType of types) {
      const field = fields.find((item) => item.type === fieldType);
      if (field) return field.id;
    }
    return null;
  };

  if (type === 'timeline') {
    const start = fields.find(
      ({ id, type }) => id === view.timeline?.startFieldId && type === 'date'
    );
    view.timeline = {
      ...view.timeline,
      startFieldId:
        start?.id ??
        (groupField?.type === 'date' ? groupField.id : first(['date'])),
    };
    if (groupField && !boardGroupFields.includes(groupField.type))
      view.groupBy = null;
  } else if (type === 'table') {
    // A table that has these settings is drawn as a timeline.
    if (view.timeline) view.timeline = null;
  } else if (type === 'board') {
    if (!groupField || !boardGroupFields.includes(groupField.type))
      view.groupBy = first(['select', ...boardGroupFields]);
  } else if (type === 'calendar') {
    if (!groupField || !calendarGroupFields.includes(groupField.type)) {
      const start = fields.find(({ id }) => id === view.timeline?.startFieldId);
      view.groupBy = start?.id ?? first(calendarGroupFields);
    }
  }

  // Only a table can set its sorts aside for the saved order. The rows were
  // shown sorted until now, so they stay that way.
  if (
    type === 'table' &&
    view.manualSort &&
    Object.keys(view.sorts ?? {}).length > 0
  )
    view.manualSort = false;

  // A timeline is stored on a table; the attribute's comment says why.
  view.layout = type === 'timeline' ? 'table' : type;
  // A name that only said the type would now be wrong.
  if (view.name === typeName(current)) view.name = typeName(type) ?? view.name;
};
