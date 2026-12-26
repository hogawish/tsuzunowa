import { fireEvent, render, screen } from '@testing-library/react';
import { it, expect, vi, afterEach } from 'vitest';

import { ViewFilters } from '@colanode/ui/components/databases/search/view-filters';
const state = vi.hoisted(() => ({
  edit: true,
  locked: false,
  shared: false,
  remove: vi.fn(),
  hook: vi.fn(),
  operator: 'or' as 'or' | 'and',
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({
    canEdit: state.edit,
    isLocked: state.locked,
    shared: state.shared,
    fields: [
      {
        id: 'status',
        name: 'Status',
        type: 'select',
        options: { ready: { name: 'Ready' } },
      },
      { id: 'done', name: 'Done', type: 'boolean' },
    ],
  }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    filters: [
      {
        id: 'g',
        type: 'group',
        operator: state.operator,
        filters: [
          {
            id: 'a',
            type: 'field',
            fieldId: 'status',
            operator: 'is_in',
            value: ['ready'],
          },
          { id: 'b', type: 'field', fieldId: 'done', operator: 'is_true' },
        ],
      },
      {
        id: 'name',
        type: 'field',
        fieldId: 'name',
        operator: 'contains',
        value: 'Keep',
      },
    ],
  }),
}));
vi.mock('@colanode/ui/hooks/use-view-filter', () => ({
  useViewFilter: (input: unknown) => {
    state.hook(input);
    return { removeFilter: state.remove };
  },
}));
vi.mock(
  '@colanode/ui/components/databases/search/view-filter-add-popover',
  () => ({
    ViewFilterAddPopover: ({ children }: { children: React.ReactNode }) =>
      children,
  })
);
vi.mock(
  '@colanode/ui/components/databases/search/view-name-field-filter',
  () => ({ ViewNameFieldFilter: () => <p>Existing Name condition</p> })
);
afterEach(() => {
  state.edit = true;
  state.locked = false;
  state.shared = false;
  state.operator = 'or';
  vi.clearAllMocks();
});
it('shows persisted OR branches and resolves option names, with existing filters intact', () => {
  render(<ViewFilters />);
  fireEvent.click(screen.getByText('OR filter group (2 conditions)'));
  expect(screen.getByText('Match any condition')).toBeVisible();
  expect(screen.getByText('Status: is in · Ready')).toBeVisible();
  expect(screen.getByText('Done: is true')).toBeVisible();
  expect(screen.getByText('Existing Name condition')).toBeVisible();
  fireEvent.click(
    screen.getByRole('button', { name: 'Remove OR filter group' })
  );
  expect(state.remove).toHaveBeenCalledOnce();
  expect(state.hook).toHaveBeenCalledWith({ viewId: 'view', filterId: 'g' });
});
it.each(['viewer', 'locked', 'shared'])(
  'lets a person in a %s database take a group away for themselves',
  (mode) => {
    state.edit = mode !== 'viewer';
    state.locked = mode === 'locked';
    state.shared = mode === 'shared';
    state.operator = 'and';
    render(<ViewFilters />);
    fireEvent.click(screen.getByText('AND filter group (2 conditions)'));
    expect(screen.getByText('Match all conditions')).toBeVisible();
    fireEvent.click(
      screen.getByRole('button', { name: 'Remove AND filter group' })
    );
    expect(state.remove).toHaveBeenCalledOnce();
  }
);
