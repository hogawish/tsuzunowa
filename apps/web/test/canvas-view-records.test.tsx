import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { CanvasView } from '@colanode/ui/components/databases/canvas/canvas-view';
import { DatabaseContext } from '@colanode/ui/contexts/database';
import { DatabaseViewContext } from '@colanode/ui/contexts/database-view';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';

const none = vi.hoisted(() => () => null);
vi.mock('@colanode/ui/components/databases/view-tabs', () => ({
  ViewTabs: none,
}));
vi.mock('@colanode/ui/components/databases/view-settings', () => ({
  ViewSettings: none,
}));
vi.mock('@colanode/ui/components/databases/view-new-record-button', () => ({
  ViewNewRecordButton: none,
}));
vi.mock('@colanode/ui/components/databases/search/view-filter-button', () => ({
  ViewFilterButton: none,
}));
vi.mock('@colanode/ui/components/databases/search/view-search-bar', () => ({
  ViewSearchBar: none,
}));
vi.mock('@colanode/ui/components/databases/canvas/canvas-surface', () => ({
  CanvasSurface: ({
    records,
  }: {
    records: { id: string; name: string; details: React.ReactNode }[];
  }) =>
    records.map((record) => (
      <article key={record.id} aria-label={record.name}>
        {record.details}
      </article>
    )),
}));
vi.mock('@colanode/ui/hooks/use-rows-per-page', () => ({
  useRowsPerPage: () => 10,
}));
vi.mock('@colanode/ui/hooks/use-records-query', () => ({
  useRecordsQuery: (
    _filters: unknown,
    _sorts: unknown,
    _limit: number,
    ids?: { mode: 'include' | 'exclude'; values: readonly string[] }
  ) => ({
    data: rows.filter(
      ({ id }) => !ids || ids.values.includes(id) === (ids.mode === 'include')
    ),
    hasNextPage: false,
    isReady: true,
    isError: false,
  }),
}));

const row = (id: string, name: string, size?: string) => ({
  id,
  type: 'record',
  name,
  databaseId: 'db',
  rootId: 'space',
  fields: size ? { size: { type: 'text', value: size } } : {},
});
const rows = [
  row('1', 'Brush'),
  row('2', 'Paint', 'Large'),
  row('3', 'Frame', 'Small'),
];

const mount = (view: object) =>
  render(
    <WorkspaceContext.Provider value={{ userId: 'user' } as never}>
      <DatabaseContext.Provider
        value={
          {
            id: 'db',
            role: 'viewer',
            fields: [{ id: 'size', type: 'text', name: 'Size', index: 'a0' }],
          } as never
        }
      >
        <DatabaseViewContext.Provider
          value={{ id: 'view', filters: [], sorts: [], ...view } as never}
        >
          <CanvasView viewNode={{ id: 'view' } as never} />
        </DatabaseViewContext.Provider>
      </DatabaseContext.Provider>
    </WorkspaceContext.Provider>
  );

const cards = () =>
  screen.getAllByRole('article').map((card) => card.getAttribute('aria-label'));

it('shows the canvas in the saved order, without the fields left empty', () => {
  mount({ manualSort: true, manualRowOrder: ['3', '1', '2'] });
  expect(cards()).toEqual(['Frame', 'Brush', 'Paint']);
  expect(screen.getByRole('article', { name: 'Frame' })).toHaveTextContent(
    'SizeSmall'
  );
  expect(screen.getByRole('article', { name: 'Brush' })).toBeEmptyDOMElement();
});

it('leaves the order to the query when no saved order is in use', () => {
  mount({ manualSort: false, manualRowOrder: ['3', '1', '2'] });
  expect(cards()).toEqual(['Brush', 'Paint', 'Frame']);
});
