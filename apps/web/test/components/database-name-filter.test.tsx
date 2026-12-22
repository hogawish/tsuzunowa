import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ViewFilterAddPopover } from '@colanode/ui/components/databases/search/view-filter-add-popover';
import { ViewNameFieldFilter } from '@colanode/ui/components/databases/search/view-name-field-filter';

const state = vi.hoisted(() => ({
  update: vi.fn(),
  close: vi.fn(),
  open: vi.fn(),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ fields: [], nameField: { name: 'Name' } }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    filters: [],
    isFieldFilterOpened: () => true,
    closeFieldFilter: state.close,
    openFieldFilter: state.open,
  }),
}));
vi.mock('@colanode/ui/hooks/use-view-filter', () => ({
  useViewFilter: () => ({ updateFilter: state.update, removeFilter: vi.fn() }),
}));

it('saves the displayed equality operator when typing into a legacy name filter', () => {
  render(
    <ViewNameFieldFilter
      filter={{
        type: 'field',
        id: 'name',
        fieldId: 'name',
        operator: 'equals',
        value: '',
      }}
    />
  );
  expect(screen.getByText('Is Equal To')).toBeTruthy();
  fireEvent.change(screen.getByRole('textbox'), {
    target: { value: 'Row 03' },
  });
  expect(state.update).toHaveBeenCalledWith({
    type: 'field',
    id: 'name',
    fieldId: 'name',
    operator: 'is_equal_to',
    value: 'Row 03',
  });
});

it('keeps the add-filter entry available for a name-only database', () => {
  render(
    <ViewFilterAddPopover>
      <button type="button">Add filter</button>
    </ViewFilterAddPopover>
  );
  expect(screen.getByRole('button', { name: 'Add filter' })).toBeTruthy();
});
