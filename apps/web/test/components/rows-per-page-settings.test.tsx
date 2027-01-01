import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { AppAppearanceContainer } from '@colanode/ui/components/app/app-appearance-container';
import { ViewSettings } from '@colanode/ui/components/databases/view-settings';
import { useRowsPerPage } from '@colanode/ui/hooks/use-rows-per-page';

const fixture = vi.hoisted(() => ({
  preference: undefined as unknown,
  override: undefined as number | null | undefined,
  layout: 'table',
  canEdit: true,
  locked: false,
  setMetadata: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: (namespace: string, key: string) => [
    key === 'database.rowsPerPage' ? fixture.preference : undefined,
    (value: unknown) => fixture.setMetadata(namespace, key, value),
  ],
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({
    id: 'view',
    layout: fixture.layout,
    rowsPerPage: fixture.override,
  }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ canEdit: fixture.canEdit, isLocked: fixture.locked }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ collections: { nodes: { update: fixture.update } } }),
}));
vi.mock('@colanode/ui/components/ui/popover', () => ({
  Popover: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@colanode/ui/components/databases/view-avatar-input', () => ({
  ViewAvatarInput: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-rename-input', () => ({
  ViewRenameInput: () => null,
}));
vi.mock('@colanode/ui/components/nodes/node-delete-dialog', () => ({
  useNodeDelete: () => () => {},
  NodeDeleteDialog: () => null,
}));
vi.mock('@colanode/ui/components/app/app-appearance-breadcrumb', () => ({
  AppAppearanceBreadcrumb: () => null,
}));
vi.mock('@colanode/ui/components/layouts/containers/container', () => ({
  Container: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

beforeEach(() => {
  fixture.preference = undefined;
  fixture.override = undefined;
  fixture.layout = 'table';
  fixture.canEdit = true;
  fixture.locked = false;
  fixture.setMetadata
    .mockReset()
    .mockImplementation((_namespace, _key, value) => {
      fixture.preference = value;
    });
  fixture.update.mockReset().mockImplementation((_id, mutate) => {
    const draft = { type: 'database_view', rowsPerPage: fixture.override };
    mutate(draft);
    fixture.override = draft.rowsPerPage;
  });
});

it('changes local preference through Appearance and clears it when selecting the default', () => {
  const rendered = render(<AppAppearanceContainer />);
  fireEvent.click(screen.getByRole('button', { name: '50' }));
  expect(fixture.setMetadata).toHaveBeenCalledWith(
    'app',
    'database.rowsPerPage',
    50
  );
  rendered.rerender(<AppAppearanceContainer />);
  fireEvent.click(screen.getByRole('button', { name: '25' }));
  expect(fixture.setMetadata).toHaveBeenLastCalledWith(
    'app',
    'database.rowsPerPage',
    undefined
  );
  expect(fixture.update).not.toHaveBeenCalled();
});

it('shows the exact custom value and returns to the reader preference when explicitly reset', () => {
  fixture.preference = 50;
  fixture.override = 200;
  const hook = renderHook(() => useRowsPerPage());
  const rendered = render(<ViewSettings />);
  const select = screen.getByLabelText(
    'Rows read at a time'
  ) as HTMLSelectElement;
  expect(select.value).toBe('200');
  expect(hook.result.current).toBe(200);
  fireEvent.change(select, { target: { value: '100' } });
  rendered.rerender(<ViewSettings />);
  hook.rerender();
  expect(select.value).toBe('100');
  expect(hook.result.current).toBe(100);
  fireEvent.change(select, { target: { value: '' } });
  rendered.rerender(<ViewSettings />);
  hook.rerender();
  expect(select.selectedOptions[0]?.textContent).toBe('My default (50)');
  expect(fixture.override).toBeNull();
  expect(hook.result.current).toBe(50);
  expect(fixture.setMetadata).not.toHaveBeenCalled();
});

it('only exposes the shared setting to editors and disables it while locked', () => {
  fixture.canEdit = false;
  const rendered = render(<ViewSettings />);
  expect(screen.queryByLabelText('Rows read at a time')).toBeNull();
  fixture.canEdit = true;
  fixture.locked = true;
  rendered.rerender(<ViewSettings />);
  expect(screen.getByLabelText('Rows read at a time')).toBeDisabled();
});

it('uses the new default for invalid local preferences and view overrides', () => {
  fixture.preference = 200;
  fixture.override = 0;
  const hook = renderHook(() => useRowsPerPage());
  expect(hook.result.current).toBe(25);
  fixture.preference = 10;
  fixture.override = null;
  hook.rerender();
  expect(hook.result.current).toBe(10);
});
