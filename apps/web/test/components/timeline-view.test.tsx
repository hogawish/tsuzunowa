import {
  BasicIndex,
  createCollection,
  localOnlyCollectionOptions,
} from '@tanstack/react-db';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type {
  LocalDatabaseViewNode,
  LocalNode,
  LocalRecordNode,
} from '@colanode/client/types';
import type { FieldAttributes, FieldValue } from '@colanode/core';
import { View } from '@colanode/ui/components/databases/view';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const opened = vi.hoisted(() => vi.fn());

vi.mock(import('@tanstack/react-router'), async (original) => ({
  ...(await original()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));
vi.mock('@colanode/ui/components/databases/database-record-link', () => ({
  DatabaseRecordLink: ({
    recordId,
    children,
  }: {
    recordId: string;
    children: React.ReactNode;
  }) => <a onClick={() => opened(recordId)}>{children}</a>,
}));
vi.mock('@colanode/ui/components/databases/view-tabs', () => ({
  ViewTabs: () => null,
}));
vi.mock('@colanode/ui/components/databases/view-fullscreen-button', () => ({
  ViewFullscreenButton: () => null,
}));

const DAY = 86_400_000;
const iso = (offset: number) => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) + offset * DAY
  )
    .toISOString()
    .slice(0, 10);
};
const text = (value: string): FieldValue => ({ type: 'string', value });
const dates = (start: number, end: number) => ({
  start: text(iso(start)),
  end: text(iso(end)),
});

const fields = [
  { id: 'start', type: 'date', name: 'Start', index: 'a0' },
  { id: 'end', type: 'date', name: 'End', index: 'a1' },
  {
    id: 'stage',
    type: 'select',
    name: 'Stage',
    index: 'a2',
    options: {
      doing: { id: 'doing', name: 'Doing', color: 'blue', index: 'a0' },
      done: { id: 'done', name: 'Done', color: 'green', index: 'a1' },
    },
  },
] as FieldAttributes[];

const setup = ({
  rows,
  timeline = { startFieldId: 'start', endFieldId: 'end', scale: 'day' },
  view: attributes = {},
  database: access = {},
  locked,
}: {
  rows: Record<string, Record<string, FieldValue>>;
  timeline?: LocalDatabaseViewNode['timeline'];
  view?: Partial<LocalDatabaseViewNode>;
  database?: Partial<ComponentProps<typeof DatabaseContext.Provider>['value']>;
  /** The row that is locked. */
  locked?: string;
}) => {
  const nodes = createCollection(
    localOnlyCollectionOptions<LocalNode>({
      getKey: (node) => node.id,
      defaultIndexType: BasicIndex,
      autoIndex: 'eager',
      initialData: [
        ...Object.entries(rows).map(
          ([id, values]) =>
            ({
              id,
              type: 'record',
              databaseId: 'db',
              name: 'Task ' + id,
              createdBy: 'someone',
              fields: values,
              ...(id === locked && { locked: true }),
            }) as LocalRecordNode
        ),
        {
          id: 'view',
          type: 'database_view',
          parentId: 'db',
          name: 'Plan',
          layout: 'table',
          index: 'a0',
          timeline,
          ...attributes,
        } as LocalDatabaseViewNode,
      ],
    })
  );
  const executeQueryAndSubscribe = vi.fn(
    async (_key: string, input: { fieldId?: string }) => {
      const counts = new Map<string, number>();
      let noValueCount = 0;
      for (const row of Object.values(rows)) {
        const value = row[input.fieldId!]?.value as string | undefined;
        if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
        else noValueCount++;
      }
      return {
        values: [...counts].map(([value, count]) => ({ value, count })),
        noValueCount,
      };
    }
  );
  vi.stubGlobal('colanode', { executeQueryAndSubscribe });
  vi.stubGlobal('eventBus', { subscribe: vi.fn(), unsubscribe: vi.fn() });

  const workspace = {
    userId: 'user',
    groupRoles: {},
    collections: { nodes },
  } as unknown as ComponentProps<typeof WorkspaceContext.Provider>['value'];
  let database = {
    id: 'db',
    rootId: 'root',
    role: 'editor',
    fields,
    canEdit: true,
    canCreateRecord: true,
    isLocked: false,
    ...access,
  } as unknown as ComponentProps<typeof DatabaseContext.Provider>['value'];
  const client = new QueryClient();
  const tree = () => (
    <QueryClientProvider client={client}>
      <WorkspaceContext.Provider value={workspace}>
        <DatabaseContext.Provider value={database}>
          <View view={nodes.get('view') as LocalDatabaseViewNode} />
        </DatabaseContext.Provider>
      </WorkspaceContext.Provider>
    </QueryClientProvider>
  );
  const screenTree = render(tree());
  nodes.subscribeChanges(() => screenTree.rerender(tree()));
  return {
    revoke: () => {
      database = {
        ...database,
        role: 'viewer',
        canEdit: false,
        canCreateRecord: false,
      };
      screenTree.rerender(tree());
    },
    values: (id: string) => (nodes.get(id) as LocalRecordNode).fields,
    view: () => nodes.get('view') as LocalDatabaseViewNode,
  };
};

const bars = () =>
  screen.queryAllByTestId('timeline-bar').map((bar) => bar.textContent);
// 40 pixels are one day at this zoom.
const drag = (
  element: Element,
  days: number,
  end: 'drop' | 'escape' | (() => void) = 'drop'
) => {
  const at = (type: string, clientX: number, target: Element | Window) =>
    act(() => {
      const event = new MouseEvent(type, { bubbles: true, clientX, button: 0 });
      Object.assign(event, { pointerId: 1, isPrimary: true });
      target.dispatchEvent(event);
    });
  at('pointerdown', 900, element);
  at('pointermove', 900 + days * 20, window);
  at('pointermove', 900 + days * 40, window);
  if (typeof end === 'function') end();
  if (end === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
  at('pointerup', 900 + days * 40, window);
  fireEvent.click(element.querySelector('a') ?? element);
};

beforeEach(() => {
  // The field list scrolls to its active item, which jsdom cannot do.
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 2000, 600)
  );
  opened.mockClear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('draws dated records as bars and counts the ones without a date', async () => {
  setup({ rows: { a: dates(0, 2), b: dates(5, 5), c: {} } });
  await waitFor(() => expect(bars()).toEqual(['Task a', 'Task b']));
  const [first, second] = screen.getAllByTestId('timeline-bar');
  expect(first!.style.width).toBe('120px');
  expect(second!.style.width).toBe('40px');
  expect(parseInt(second!.style.left) - parseInt(first!.style.left)).toBe(200);
  expect(screen.getByTestId('timeline-today')).toBeInTheDocument();
  expect(await screen.findByText('No Start')).toBeInTheDocument();
  expect(screen.getByText('(1)')).toBeInTheDocument();
});

it('saves a move and each pulled side', async () => {
  const { values } = setup({ rows: { a: dates(0, 2) } });
  drag(await screen.findByTestId('timeline-bar'), 3);
  expect(values('a')).toEqual(dates(3, 5));
  drag(screen.getByTestId('timeline-start'), -1);
  expect(values('a')).toEqual(dates(2, 5));
  drag(screen.getByTestId('timeline-end'), 4);
  expect(values('a')).toEqual(dates(2, 9));
  // The click that ends a drag must not open the record.
  expect(opened).not.toHaveBeenCalled();
});

it('opens the record on a click and saves nothing', async () => {
  const { values } = setup({ rows: { a: dates(0, 2) } });
  drag(await screen.findByTestId('timeline-bar'), 0);
  expect(opened).toHaveBeenCalledWith('a');
  expect(values('a')).toEqual(dates(0, 2));
});

it('puts the bar back on Escape', async () => {
  const { values } = setup({ rows: { a: dates(0, 2) } });
  const bar = await screen.findByTestId('timeline-bar');
  const left = bar.style.left;
  drag(bar, 3, 'escape');
  expect(values('a')).toEqual(dates(0, 2));
  expect(screen.getByTestId('timeline-bar').style.left).toBe(left);
});

it('does not let a reader who may only look change a date', async () => {
  const { values } = setup({
    rows: { a: dates(0, 2) },
    database: { role: 'viewer', canEdit: false, canCreateRecord: false },
  });
  drag(await screen.findByTestId('timeline-bar'), 3);
  expect(values('a')).toEqual(dates(0, 2));
  expect(screen.queryByTestId('timeline-end')).toBeNull();
  expect(screen.queryByText('Add record')).toBeNull();
});

it('abandons an active drag when access changes before drop', async () => {
  const { values, revoke } = setup({ rows: { a: dates(0, 2) } });
  drag(await screen.findByTestId('timeline-bar'), 3, revoke);
  expect(values('a')).toEqual(dates(0, 2));
  expect(screen.queryByTestId('timeline-end')).toBeNull();
});

it('offers no sides to pull without an end field', async () => {
  setup({
    rows: { a: dates(0, 2) },
    timeline: { startFieldId: 'start', scale: 'day' },
  });
  expect((await screen.findByTestId('timeline-bar')).style.width).toBe('40px');
  expect(screen.queryByTestId('timeline-end')).toBeNull();
});

it('applies the filters of the view', async () => {
  setup({
    rows: {
      a: { ...dates(0, 2), stage: text('doing') },
      b: { ...dates(0, 2), stage: text('done') },
    },
    view: {
      filters: {
        f: {
          id: 'f',
          type: 'field',
          fieldId: 'stage',
          operator: 'is_in',
          value: ['done'],
        },
      },
    },
  });
  await waitFor(() => expect(bars()).toEqual(['Task b']));
});

it('groups rows, keeping the ones whose option is gone', async () => {
  setup({
    rows: {
      a: { ...dates(0, 2), stage: text('done') },
      b: { ...dates(0, 2), stage: text('doing') },
      c: dates(0, 2),
      d: { ...dates(0, 2), stage: text('deleted') },
    },
    view: { groupBy: 'stage' },
  });
  await waitFor(() =>
    expect(bars()).toEqual(['Task b', 'Task a', 'Task d', 'Task c'])
  );
  fireEvent.click(screen.getByRole('button', { name: /Done/ }));
  expect(bars()).toEqual(['Task b', 'Task d', 'Task c']);
});

it('draws only the rows around the ones in sight', async () => {
  setup({
    rows: Object.fromEntries(
      Array.from({ length: 300 }, (_, index) => [
        String(index).padStart(3, '0'),
        dates(0, 1),
      ])
    ),
  });
  await waitFor(() => expect(bars().length).toBeGreaterThan(10));
  expect(bars().length).toBeLessThan(40);
  const scroller = screen.getByTestId('timeline-scroller');
  fireEvent.scroll(scroller, { target: { scrollTop: 285 * 36 } });
  await waitFor(() => expect(bars()).toContain('Task 299'));
  expect(new Set(bars()).size).toBe(bars().length);
  fireEvent.scroll(scroller, { target: { scrollTop: 0 } });
  await waitFor(() => expect(bars()).toContain('Task 000'));
});

it('asks for a start date before it draws anything', async () => {
  const { view } = setup({ rows: { a: dates(0, 2) }, timeline: {} });
  expect(
    screen.getByText('Please select the date field each bar starts on.')
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByText('Start'));
  await waitFor(() => expect(bars()).toEqual(['Task a']));
  expect(view()).toMatchObject({
    layout: 'table',
    timeline: { startFieldId: 'start' },
  });
});

it.each(['timeline', 'list', 'gallery'] as const)(
  'marks only the locked row in the %s, in front of its name',
  async (layout) => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    setup({
      rows: { a: dates(0, 2), b: dates(5, 5) },
      view: { layout },
      locked: 'a',
    });
    const mark = await screen.findByTitle('Locked');
    expect(mark.closest('a')).toHaveTextContent('Task a');
    expect(mark.nextSibling).toHaveTextContent('Task a');
    expect(screen.getAllByText('Task b').length).toBeGreaterThan(0);
  }
);

it('marks a locked row among the ones without a date', async () => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  setup({ rows: { a: {}, b: {} }, locked: 'a' });
  fireEvent.click(await screen.findByText('No Start'));
  const mark = await screen.findByTitle('Locked');
  expect(mark.parentElement).toHaveTextContent('Task a');
  expect(screen.getByText('Task b')).toBeInTheDocument();
});
