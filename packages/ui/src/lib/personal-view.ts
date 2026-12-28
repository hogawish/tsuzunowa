import { isEqual } from 'lodash-es';
import { z } from 'zod/v4';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import {
  adaptFiltersToFields,
  type DatabaseViewFilterAttributes,
  databaseViewFilterAttributesSchema,
  type DatabaseViewSortAttributes,
  type FieldAttributes,
  databaseViewSortAttributesSchema,
  generateId,
  IdType,
  previousFieldIds,
  SpecialId,
} from '@colanode/core';

/** The part of a view that a person can also change for themselves. */
type SharedView = Pick<
  LocalDatabaseViewNode,
  'filters' | 'sorts' | 'manualSort'
>;

const filter = databaseViewFilterAttributesSchema.nullable();
const sorts = z.array(databaseViewSortAttributesSchema);

/**
 * What one person changed in a view without changing the view. It holds only
 * the differences, so whatever others change elsewhere in the view still
 * arrives. `was` is the shared setting a change started from: if the shared
 * setting is no longer that one, somebody else changed it too.
 *
 * The filters are compared one by one, because each works by itself. The sorts
 * are one setting, because their order decides which of them counts first.
 */
const personalViewSchema = z.object({
  // Null stands for no such filter.
  filters: z
    .record(z.string(), z.object({ mine: filter, was: filter }))
    .optional(),
  sorts: z.object({ mine: sorts, was: sorts }).optional(),
  manualSort: z.boolean().optional(),
});

export type PersonalView = z.infer<typeof personalViewSchema>;

/** Reads what this device kept. Anything it cannot use counts as no change. */
export const parsePersonalView = (value: unknown): PersonalView =>
  personalViewSchema.safeParse(value).data ?? {};

// Stored values went through JSON, which leaves out what is undefined.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const same = (a: unknown, b: unknown) => isEqual(plain(a), plain(b));

// The ID of a sort can change when it is stored, and says nothing by itself.
const order = (sorts: readonly DatabaseViewSortAttributes[]) =>
  sorts.map(({ fieldId, direction }) => [fieldId, direction]);
const sameSorts = (
  a: readonly DatabaseViewSortAttributes[],
  b: readonly DatabaseViewSortAttributes[]
) => isEqual(order(a), order(b));

const sharedFilter = (view: SharedView, id: string) =>
  view.filters?.[id] ?? null;
const sharedSorts = (view: SharedView) => Object.values(view.sorts ?? {});

/** Leaves out the changes that the shared view has by now. */
export const prunePersonalView = (
  view: SharedView,
  personal: PersonalView
): PersonalView => {
  const filters = Object.entries(personal.filters ?? {}).filter(
    ([id, { mine }]) => !same(mine, sharedFilter(view, id))
  );
  return {
    ...(filters.length > 0 && { filters: Object.fromEntries(filters) }),
    ...(personal.sorts &&
      !sameSorts(personal.sorts.mine, sharedSorts(view)) && {
        sorts: personal.sorts,
      }),
    ...(personal.manualSort !== undefined &&
      personal.manualSort !== !!view.manualSort && {
        manualSort: personal.manualSort,
      }),
  };
};

/** Follows the columns whose type was changed since, as the view does. */
export const adaptPersonalView = (
  personal: PersonalView,
  fields: readonly FieldAttributes[]
): PersonalView => {
  const now = new Map(
    fields.flatMap((field) =>
      previousFieldIds(field).map((id) => [id, field.id] as const)
    )
  );
  if (now.size === 0) return personal;
  const adapt = (value: DatabaseViewFilterAttributes | null) =>
    value && adaptFiltersToFields({ value }, fields).value!;
  const sort = (value: DatabaseViewSortAttributes) => ({
    ...value,
    fieldId: now.get(value.fieldId) ?? value.fieldId,
  });
  return {
    ...personal,
    ...(personal.filters && {
      filters: Object.fromEntries(
        Object.entries(personal.filters).map(([id, { mine, was }]) => [
          id,
          { mine: adapt(mine), was: adapt(was) },
        ])
      ),
    }),
    ...(personal.sorts && {
      sorts: {
        mine: personal.sorts.mine.map(sort),
        was: personal.sorts.was.map(sort),
      },
    }),
  };
};

/** Leaves out the changes to fields that are no longer in the database. */
export const withoutMissingFields = (
  personal: PersonalView,
  fieldIds: readonly string[]
): PersonalView => {
  const known = new Set<string>([...fieldIds, SpecialId.Name]);
  const kept = ({ fieldId }: DatabaseViewSortAttributes) => known.has(fieldId);
  return {
    ...personal,
    ...(personal.filters && {
      filters: Object.fromEntries(
        Object.entries(personal.filters).filter(
          ([, { mine }]) => mine?.type !== 'field' || known.has(mine.fieldId)
        )
      ),
    }),
    ...(personal.sorts && {
      sorts: { ...personal.sorts, mine: personal.sorts.mine.filter(kept) },
    }),
  };
};

export const isPersonalViewEmpty = (personal: PersonalView) =>
  Object.keys(personal).length === 0;

/** Whether somebody changed the same settings in the shared view meanwhile. */
export const hasSharedViewMoved = (view: SharedView, personal: PersonalView) =>
  Object.entries(personal.filters ?? {}).some(
    ([id, { was }]) => !same(was, sharedFilter(view, id))
  ) ||
  (!!personal.sorts && !sameSorts(personal.sorts.was, sharedSorts(view)));

/** The filters and sorts to show: the shared ones with the changes on top. */
export const mergePersonalView = (view: SharedView, personal: PersonalView) => {
  const filters = { ...view.filters };
  for (const [id, { mine }] of Object.entries(personal.filters ?? {})) {
    if (mine) filters[id] = mine;
    else delete filters[id];
  }
  return {
    filters: Object.values(filters),
    sorts: personal.sorts?.mine ?? sharedSorts(view),
    manualSort: personal.manualSort ?? view.manualSort,
  };
};

export const changePersonalFilter = (
  view: SharedView,
  personal: PersonalView,
  id: string,
  mine: DatabaseViewFilterAttributes | null
): PersonalView =>
  prunePersonalView(view, {
    ...personal,
    filters: {
      ...personal.filters,
      [id]: {
        mine: plain(mine),
        // A change made before keeps what it started from, also when that was
        // no filter at all.
        was: (personal.filters?.[id] ?? { was: plain(sharedFilter(view, id)) })
          .was,
      },
    },
  });

export const changePersonalSorts = (
  view: SharedView,
  personal: PersonalView,
  change: (sorts: DatabaseViewSortAttributes[]) => DatabaseViewSortAttributes[]
): PersonalView => {
  const shared = sharedSorts(view);
  return prunePersonalView(view, {
    ...personal,
    sorts: {
      mine: plain(change(personal.sorts?.mine ?? shared)),
      was: personal.sorts?.was ?? plain(shared),
    },
  });
};

/** Writes the changes into the shared view. */
export const applyPersonalView = (
  draft: SharedView,
  personal: PersonalView
) => {
  if (personal.filters) {
    const filters = { ...draft.filters };
    for (const [id, { mine }] of Object.entries(personal.filters)) {
      if (mine) filters[id] = mine;
      else delete filters[id];
    }
    draft.filters = Object.keys(filters).length > 0 ? filters : undefined;
  }
  if (personal.sorts) {
    const { mine } = personal.sorts;
    // The view stores its sorts by ID, in the order the IDs were first used.
    // An ID used before would go back to its old place, so among several
    // sorts a new one gets an ID of its own. If the stored ones have to change
    // places, they all do.
    const stored = Object.keys(draft.sorts ?? {});
    const kept = stored.filter((id) => mine.some((sort) => sort.id === id));
    const inPlace = kept.every((id, position) => mine[position]?.id === id);
    const entries = mine.map((sort) => {
      const keepsId =
        mine.length === 1 || (inPlace && stored.includes(sort.id));
      const id = keepsId ? sort.id : generateId(IdType.ViewSort);
      return [id, { ...sort, id }] as const;
    });
    draft.sorts = entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }
  if (personal.manualSort !== undefined) draft.manualSort = personal.manualSort;
};
