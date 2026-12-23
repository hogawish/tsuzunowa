import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { DeferredDatabase } from '@colanode/ui/components/databases/deferred-database';
import { WorkspaceContext } from '@colanode/ui/contexts/workspace';
import { deferLoad, loadAllDeferred } from '@colanode/ui/lib/deferred-loads';
import { buildPageExport } from '@colanode/ui/lib/page-export';

vi.mock('@colanode/ui/hooks/use-metadata', () => ({
  useMetadata: () => [undefined, vi.fn()],
}));

const nodes = { isLoadingSubset: false };

// jsdom lays nothing out: put each frame a screen and a half below the last.
let frames: HTMLElement[];
beforeEach(() => {
  frames = [];
  nodes.isLoadingSubset = false;
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      if (!frames.includes(this)) frames.push(this);
      return new DOMRect(0, frames.indexOf(this) * 1200, 800, 1000);
    }
  );
});
afterEach(async () => {
  cleanup();
  // The queue outlives a test; let its last timer find it empty.
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
});

const page = (count: number) => (
  <WorkspaceContext.Provider value={{ collections: { nodes } } as never}>
    {Array.from({ length: count }, (_, index) => (
      <DeferredDatabase key={index} wrap={(frame) => <div>{frame}</div>}>
        <p>rows {index}</p>
      </DeferredDatabase>
    ))}
  </WorkspaceContext.Provider>
);

const drawn = () => screen.queryAllByText(/^rows/).map((e) => e.textContent);
const next = () => act(() => vi.advanceTimersByTimeAsync(61));

it('draws the database on screen at once and the rest one by one in page order', async () => {
  render(page(3));
  expect(drawn()).toEqual(['rows 0']);
  expect(screen.getAllByText('Loading database…')).toHaveLength(2);

  await next();
  expect(drawn()).toEqual(['rows 0', 'rows 1']);
  await next();
  expect(drawn()).toEqual(['rows 0', 'rows 1', 'rows 2']);
});

it('draws the nearest first, whatever order they were put off in', async () => {
  const loads: number[] = [];
  for (const distance of [900, 100, Infinity, 500])
    deferLoad({
      load: () => loads.push(distance),
      isBusy: () => false,
      distance: () => distance,
    });
  for (let i = 0; i < 4; i++) await next();
  expect(loads).toEqual([100, 500, 900, Infinity]);
});

it('leaves the rest alone while something on screen is still being read', async () => {
  nodes.isLoadingSubset = true;
  render(page(2));
  for (let i = 0; i < 10; i++) await next();
  expect(drawn()).toEqual(['rows 0']);

  nodes.isLoadingSubset = false;
  await next();
  expect(drawn()).toEqual(['rows 0', 'rows 1']);
});

it('forgets a database that left the page before its turn', async () => {
  const load = vi.fn();
  const withdraw = deferLoad({ load, isBusy: () => false, distance: () => 0 });
  withdraw();
  await next();
  loadAllDeferred();
  expect(load).not.toHaveBeenCalled();
});

it('puts every database into an export, also those not scrolled to yet', async () => {
  nodes.isLoadingSubset = true;
  const { container } = render(page(3));
  let result!: Promise<string>;
  act(() => {
    result = buildPageExport(container, 'Page');
  });
  const html = await result;
  for (const index of [0, 1, 2]) expect(html).toContain(`rows ${index}`);
  expect(html).not.toContain('Loading database');
});
