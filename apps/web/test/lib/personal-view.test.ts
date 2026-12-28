import { expect, it } from 'vitest';

import {
  type DatabaseViewAttributes,
  databaseViewAttributesSchema,
  type DatabaseViewFilterAttributes,
  type DatabaseViewSortAttributes,
} from '@colanode/core';
import { YDoc } from '@colanode/crdt';
import {
  adaptPersonalView,
  applyPersonalView,
  changePersonalFilter,
  changePersonalSorts,
  hasSharedViewMoved,
  isPersonalViewEmpty,
  mergePersonalView,
  parsePersonalView,
  prunePersonalView,
  withoutMissingFields,
} from '@colanode/ui/lib/personal-view';

type Shared = Pick<DatabaseViewAttributes, 'filters' | 'sorts' | 'manualSort'>;

const filter = (id: string, value: string): DatabaseViewFilterAttributes => ({
  id,
  fieldId: id,
  type: 'field',
  operator: 'contains',
  value,
});
const sort = (
  id: string,
  direction: 'asc' | 'desc' = 'asc'
): DatabaseViewSortAttributes => ({ id, fieldId: id, direction });
const byId = <T extends { id: string }>(...entries: T[]) =>
  Object.fromEntries(entries.map((entry) => [entry.id, entry]));
const shared: Shared = { filters: byId(filter('a', '1'), filter('b', '2')) };

it('keeps what others change elsewhere in the view', () => {
  const mine = changePersonalFilter(shared, {}, 'a', filter('a', 'mine'));
  const later = { filters: byId(filter('a', '1'), filter('b', 'theirs')) };
  expect(mergePersonalView(later, mine).filters).toEqual([
    filter('a', 'mine'),
    filter('b', 'theirs'),
  ]);
  expect(hasSharedViewMoved(later, mine)).toBe(false);

  const draft = structuredClone(later);
  applyPersonalView(draft, mine);
  expect(draft.filters).toEqual(
    byId(filter('a', 'mine'), filter('b', 'theirs'))
  );
});

it('keeps my change and says so when someone changed the same filter', () => {
  const mine = changePersonalFilter(shared, {}, 'a', filter('a', 'mine'));
  const later = { filters: byId(filter('a', 'theirs'), filter('b', '2')) };
  expect(mergePersonalView(later, mine).filters[0]).toEqual(
    filter('a', 'mine')
  );
  expect(hasSharedViewMoved(later, mine)).toBe(true);
  // Going on with it does not make their change unseen.
  const more = changePersonalFilter(later, mine, 'a', filter('a', 'more'));
  expect(hasSharedViewMoved(later, more)).toBe(true);
});

it('notices that someone added the filter I also added', () => {
  const mine = changePersonalFilter({}, {}, 'a', filter('a', 'mine'));
  const later = { filters: byId(filter('a', 'theirs')) };
  const more = changePersonalFilter(later, mine, 'a', filter('a', 'more'));
  expect(hasSharedViewMoved(later, more)).toBe(true);
});

it('has nothing left once it is like the shared view', () => {
  const gone = changePersonalFilter(shared, {}, 'a', null);
  expect(mergePersonalView(shared, gone).filters).toEqual([filter('b', '2')]);
  expect(
    isPersonalViewEmpty(
      changePersonalFilter(shared, gone, 'a', filter('a', '1'))
    )
  ).toBe(true);
  expect(
    isPersonalViewEmpty(
      prunePersonalView({ filters: byId(filter('b', '2')) }, gone)
    )
  ).toBe(true);
  const added = changePersonalFilter(shared, {}, 'c', filter('c', '3'));
  expect(
    isPersonalViewEmpty(changePersonalFilter(shared, added, 'c', null))
  ).toBe(true);
  expect(
    isPersonalViewEmpty(
      prunePersonalView({ manualSort: true }, { manualSort: true })
    )
  ).toBe(true);
});

it('ignores filters and sorts on fields that were deleted', () => {
  const mine = changePersonalSorts(
    {},
    changePersonalFilter({}, {}, 'a', filter('a', '1')),
    () => [sort('a'), sort('b')]
  );
  const left = prunePersonalView({}, withoutMissingFields(mine, ['b']));
  expect(mergePersonalView({}, left)).toMatchObject({
    filters: [],
    sorts: [sort('b')],
  });
});

it('reads anything this device cannot use as no change', () => {
  for (const value of [undefined, null, 'x', { filters: { a: 1 } }])
    expect(parsePersonalView(value)).toEqual({});
  const mine = changePersonalFilter({}, {}, 'a', filter('a', '1'));
  expect(parsePersonalView(JSON.parse(JSON.stringify(mine)))).toEqual(mine);
});

/** Stores the sorts the way the app does, and reads them on another device. */
const store = (...steps: Shared[]) => {
  const doc = new YDoc();
  for (const step of steps)
    doc.update(databaseViewAttributesSchema, {
      type: 'database_view',
      parentId: 'db',
      layout: 'table',
      name: 'Main',
      index: 'a0',
      ...step,
    });
  return new YDoc(doc.getState()).getObject<DatabaseViewAttributes>();
};
const orderOf = (view: Shared) =>
  Object.values(view.sorts ?? {}).map(({ fieldId }) => fieldId);

it.each([
  { name: 'new last', before: ['a', 'b'], mine: ['a', 'b', 'c'] },
  { name: 'new first', before: ['a', 'b'], mine: ['c', 'a', 'b'] },
  { name: 'other order', before: ['a', 'b'], mine: ['b', 'a'] },
  { name: 'used before', before: ['b'], mine: ['b', 'a'], ever: ['a', 'b'] },
])('stores the sorts in the order I chose: $name', (each) => {
  const steps = [each.ever ?? each.before, each.before].map((ids) => ({
    sorts: byId(...ids.map((id) => sort(id))),
  }));
  const before = store(...steps);
  expect(orderOf(before)).toEqual(each.before);
  const mine = changePersonalSorts(before, {}, () =>
    each.mine.map((id) => sort(id))
  );
  const draft = structuredClone(before);
  applyPersonalView(draft, mine);
  const after = store(...steps, draft);
  expect(orderOf(after)).toEqual(each.mine);
  expect(isPersonalViewEmpty(prunePersonalView(after, mine))).toBe(true);
});

it('follows a column whose type was changed', () => {
  const mine = changePersonalSorts({ sorts: byId(sort('a')) }, {}, () => [
    sort('a', 'desc'),
  ]);
  const adapted = adaptPersonalView(mine, [
    {
      id: 'new',
      type: 'number',
      name: 'Price',
      index: 'a0',
      previous: [{ id: 'a', type: 'text' }],
    },
  ]);
  expect(adapted.sorts?.mine.map(({ fieldId }) => fieldId)).toEqual(['new']);
  expect(adapted.sorts?.was.map(({ fieldId }) => fieldId)).toEqual(['new']);
});
