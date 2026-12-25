import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalDatabaseViewNode } from '@colanode/client/types';
import type { DatabaseViewLayout, FieldAttributes } from '@colanode/core';
import { ViewTab } from '@colanode/ui/components/databases/view-tab';
import { changeDatabaseViewType } from '@colanode/ui/lib/database-view-types';

const state = vi.hoisted(() => ({
  database: { canEdit: true, isLocked: false, fields: [] as unknown[] },
  update: vi.fn(),
  insert: vi.fn(),
  remove: vi.fn(),
  select: vi.fn(),
  views: [] as unknown[],
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => state.database,
}));
vi.mock('@colanode/ui/contexts/database-views', () => ({
  useDatabaseViews: () => ({
    views: state.views,
    onActiveViewChange: state.select,
  }),
}));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({
    userId: 'actor',
    collections: {
      nodes: {
        update: state.update,
        insert: state.insert,
        delete: state.remove,
      },
    },
  }),
}));
vi.mock('@tanstack/react-router', () => ({
  useRouter: () => ({ state: { matches: [] } }),
}));

const field = (id: string, type: string) =>
  ({ id, type, name: id, index: id }) as FieldAttributes;
const fields = [
  field('text', 'text'),
  field('people', 'collaborator'),
  field('status', 'select'),
  field('made', 'created_at'),
  field('due', 'date'),
];
const makeView = (attributes: Partial<LocalDatabaseViewNode> = {}) =>
  ({
    id: 'view',
    type: 'database_view',
    parentId: 'database',
    name: 'My view',
    layout: 'table',
    index: 'a0',
    filters: { text: { id: 'text' } },
    ...attributes,
  }) as LocalDatabaseViewNode;

describe('changing the type of a view', () => {
  const change = (
    view: Partial<LocalDatabaseViewNode>,
    type: DatabaseViewLayout,
    list = fields
  ) => {
    const draft = makeView(view);
    changeDatabaseViewType(draft, type, list);
    return draft;
  };

  it('picks a property that can group a board or place a calendar', () => {
    expect(change({}, 'board')).toMatchObject({
      layout: 'board',
      groupBy: 'status',
      filters: { text: { id: 'text' } },
    });
    expect(change({ groupBy: 'people' }, 'board').groupBy).toBe('people');
    expect(change({ layout: 'board', groupBy: 'status' }, 'calendar')).toEqual(
      makeView({ layout: 'calendar', groupBy: 'due' })
    );
    // Nothing suits, so the view asks for a property as a new one does.
    expect(change({ groupBy: 'text' }, 'board', [fields[0]!]).groupBy).toBe(
      null
    );
  });

  it('turns a calendar into a timeline and back', () => {
    const view = change({ layout: 'calendar', groupBy: 'due' }, 'timeline');
    expect(view).toMatchObject({
      layout: 'table',
      timeline: { startFieldId: 'due' },
      groupBy: null,
    });
    changeDatabaseViewType(view, 'calendar', fields);
    expect(view).toMatchObject({ layout: 'calendar', groupBy: 'due' });
    changeDatabaseViewType(view, 'table', fields);
    // Left in place, these settings would draw the table as a timeline.
    expect(view).toMatchObject({ layout: 'table', timeline: null });
  });

  it('keeps the rows sorted when a sorted view becomes a table', () => {
    const sorts = {
      s: { id: 's', fieldId: 'text', direction: 'asc' as const },
    };
    const list = { layout: 'list' as const, manualSort: true };
    expect(change({ ...list, sorts }, 'table').manualSort).toBe(false);
    // Without a sort the rows were in the saved order, and stay in it.
    expect(change(list, 'table').manualSort).toBe(true);
  });

  it('renames only a view that is called after its type', () => {
    expect(change({ name: 'Table' }, 'list').name).toBe('List');
    expect(change({}, 'list').name).toBe('My view');
  });
});

describe('the menu on a tab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.database = { canEdit: true, isLocked: false, fields };
    const saved = { isPersisted: { promise: Promise.resolve() } };
    state.insert.mockReturnValue(saved);
    state.update.mockReturnValue(saved);
  });
  const mount = (view = makeView(), isActive = true) => {
    state.views = [view, makeView({ id: 'next', index: 'a1' })];
    const onClick = vi.fn();
    render(<ViewTab view={view} isActive={isActive} onClick={onClick} />);
    return onClick;
  };
  const openMenu = () => fireEvent.contextMenu(screen.getByText('My view'));

  it('changes the type', async () => {
    const onClick = mount();
    openMenu();
    fireEvent.click(await screen.findByText('Change view type'));
    fireEvent.click(await screen.findByText('Board'));
    const draft = makeView();
    state.update.mock.calls[0]!.at(-1)(draft);
    expect(state.update.mock.calls[0]![0]).toBe('view');
    expect(draft).toMatchObject({ layout: 'board', groupBy: 'status' });
    expect(onClick).not.toHaveBeenCalled();
  });

  it('puts a copy behind the view and shows it', async () => {
    mount(makeView({ inline: true }));
    openMenu();
    fireEvent.click(await screen.findByText('Duplicate view'));
    const copy = state.insert.mock.calls[0]![0] as LocalDatabaseViewNode;
    expect(copy).toMatchObject({ name: 'My view (copy)', layout: 'table' });
    expect(copy.inline).toBeUndefined();
    expect(copy.id).not.toBe('view');
    expect(copy.index > 'a0' && copy.index < 'a1').toBe(true);
    await waitFor(() => expect(state.select).toHaveBeenCalledWith(copy.id));
  });

  it('asks before it deletes', async () => {
    mount();
    openMenu();
    fireEvent.click(await screen.findByText('Delete view'));
    expect(await screen.findByText('Delete this view?')).toBeInTheDocument();
    expect(state.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(state.remove).toHaveBeenCalledExactlyOnceWith('view');
  });

  it('is only there on the view on show, for people who may change it', () => {
    mount(makeView(), false);
    expect(screen.queryByRole('button')).toBeNull();
    state.database = { canEdit: true, isLocked: true, fields };
    mount();
    state.database = { canEdit: false, isLocked: false, fields };
    mount();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
