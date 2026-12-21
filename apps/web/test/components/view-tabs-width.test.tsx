import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { ViewTabs } from '@colanode/ui/components/databases/view-tabs';

vi.mock('@colanode/ui/contexts/database', () => ({
  useDatabase: () => ({ canEdit: false, isLocked: true }),
}));
vi.mock('@colanode/ui/contexts/database-views', () => ({
  useDatabaseViews: () => ({
    views: Array.from({ length: 40 }, (_, index) => ({
      id: 'view-' + index,
      name: 'Imported view ' + index,
      layout: 'table',
    })),
    activeViewId: 'view-0',
    onActiveViewChange: () => {},
    inline: true,
  }),
}));

// A view keeps its tab however many there are. If the row cannot shrink and
// scroll through itself, it pushes the page wider than the window and takes
// the settings and filter controls out of reach; if a tab can shrink, its
// name is squeezed until it reads downwards, one character to a line.
it('keeps every tab name on one line and sends the overflow through the row', () => {
  const { container } = render(<ViewTabs />);

  const row = container.firstElementChild as HTMLElement;
  expect(row.className).toContain('min-w-0');
  expect(row.className).toContain('overflow-x-auto');

  const tab = screen.getByText('Imported view 7').closest('div')!;
  expect(tab.className).toContain('shrink-0');
  expect(tab.className).toContain('whitespace-nowrap');
});
