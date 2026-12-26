import { render } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { BoardViewColumns } from '@colanode/ui/components/databases/boards/board-view-columns';
import { CalendarViewGrid } from '@colanode/ui/components/databases/calendars/calendar-view-grid';
import { CalendarViewNoValueCount } from '@colanode/ui/components/databases/calendars/calendar-view-no-value-count';
import { buildPageExport } from '@colanode/ui/lib/page-export';

const state = vi.hoisted(() => ({ pending: true, failed: false }));
vi.mock('@colanode/ui/contexts/workspace', () => ({
  useWorkspace: () => ({ userId: 'test' }),
}));
vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ fields: [] }),
}));
vi.mock('@colanode/ui/contexts/database-view', () => ({
  useDatabaseView: () => ({ filters: [], sorts: [] }),
}));
vi.mock('@colanode/ui/hooks/use-record-counts', () => ({
  useRecordCounts: () => ({
    isPending: state.pending,
    isError: state.failed,
    data: state.pending
      ? undefined
      : { values: [{ value: 'one', count: 1 }], noValueCount: 0 },
  }),
}));
vi.mock('@colanode/ui/hooks/use-records-query', () => ({
  useRecordsQuery: () => ({
    isReady: !state.pending && !state.failed,
    isError: state.failed,
    data: [],
  }),
}));
vi.mock('@colanode/ui/components/databases/boards/board-view-column', () => ({
  BoardViewColumn: () => <p>Board row</p>,
}));
vi.mock(
  '@colanode/ui/components/databases/calendars/calendar-view-no-value-list',
  () => ({ CalendarViewNoValueList: () => null })
);
vi.mock('react-day-picker', () => ({
  getDefaultClassNames: () => ({}),
  DayPicker: () => <p>{state.pending ? 'Empty calendar' : 'Calendar row'}</p>,
}));

beforeEach(() => {
  state.pending = true;
  state.failed = false;
});
it.each([
  'collaborator',
  'created_by',
  'select',
  'multi_select',
  'calendar',
  'undated',
])(
  'waits for %s before exporting and rejects an incomplete read',
  async (type) => {
    const field = { id: 'group', name: 'Group', type, options: {} } as never;
    const tree = () =>
      type === 'calendar' ? (
        <CalendarViewGrid
          field={field}
          month={new Date(2027, 0, 1)}
          onMonthChange={() => undefined}
        />
      ) : type === 'undated' ? (
        <CalendarViewNoValueCount field={field} />
      ) : (
        <BoardViewColumns field={field} />
      );
    const view = render(tree());
    let settled = false;
    const result = buildPageExport(view.container, 'Page').then((html) => {
      settled = true;
      return html;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    state.pending = false;
    view.rerender(tree());
    const html = await result;
    if (type !== 'undated')
      expect(html).toContain(
        type === 'calendar' ? 'Calendar row' : 'Board row'
      );
    state.failed = true;
    view.rerender(tree());
    await expect(buildPageExport(view.container, 'Page')).rejects.toThrow(
      /database/i
    );
  }
);
