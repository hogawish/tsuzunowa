import { render, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';

import { useTableWindow } from '@colanode/ui/components/databases/tables/table-window';
import { buildPageExport } from '@colanode/ui/lib/page-export';

const records = Array.from({ length: 350 }, (_, i) => ({ id: 'item-' + i }));
function Table() {
  const windowed = useTableWindow(records);
  return (
    <div ref={windowed.body}>
      {windowed.rows.map(({ index }) => (
        <div key={index} data-window-row={records[index]!.id}>
          {records[index]!.id}
        </div>
      ))}
    </div>
  );
}

it('exports loaded rows beyond the window and releases copied rows', async () => {
  const { container } = render(<Table />);
  const mounted = () => container.querySelectorAll('[data-window-row]').length;
  await waitFor(() => expect(mounted()).toBeGreaterThan(0));
  expect(mounted()).toBeLessThan(100);
  const html = await buildPageExport(container, 'Table');
  expect(html.match(/item-\d+/g)).toEqual(records.map((row) => row.id));
  await waitFor(() => expect(mounted()).toBeLessThan(100));
});
