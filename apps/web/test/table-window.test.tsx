import { act, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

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

it('keeps the rows on show when the table passes 100 rows either way', async () => {
  // The reader is some 50 rows down, as the page above the table says.
  const rect = vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(() => new DOMRect(0, -1650, 800, 3300));
  const Editable = ({ rows }: { rows: { id: string }[] }) => {
    const windowed = useTableWindow(rows);
    return (
      <div ref={windowed.body}>
        {windowed.rows.map(({ index }) => (
          <div key={rows[index]!.id} data-window-row={rows[index]!.id}>
            <textarea aria-label={rows[index]!.id} />
          </div>
        ))}
      </div>
    );
  };
  const all = records.slice(0, 101);
  const shorter = (by: number) => all.slice(0, all.length - by);
  const view = render(<Editable rows={shorter(2)} />);
  const typed = view.getByLabelText('item-5');
  const seen = view.getByLabelText('item-55');
  const removed: Node[] = [];
  const observer = new MutationObserver((changes) => {
    for (const change of changes) removed.push(...change.removedNodes);
  });
  observer.observe(view.container, { childList: true, subtree: true });
  act(() => typed.focus());

  for (const rows of [all, shorter(1), all, shorter(2), all]) {
    view.rerender(<Editable rows={rows} />);
    await act(async () => {});
    expect(typed).toHaveFocus();
    expect(view.getByLabelText('item-5')).toBe(typed);
    expect(view.getByLabelText('item-55')).toBe(seen);
    const mounted = view.container.querySelectorAll('textarea').length;
    if (rows.length > 100) expect(mounted).toBeLessThan(100);
    else expect(mounted).toBe(rows.length);
  }
  for (const node of removed) {
    expect(node.contains(typed)).toBe(false);
    expect(node.contains(seen)).toBe(false);
  }
  observer.disconnect();
  rect.mockRestore();
});
