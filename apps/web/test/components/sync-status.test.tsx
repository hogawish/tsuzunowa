import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { expect, it, vi } from 'vitest';

import { SyncStatus } from '@colanode/ui/components/ui/sync-status';
import {
  ActivePageSync,
  ActivePageSyncProvider,
  useActivePageSync,
  usePublishPageSync,
} from '@colanode/ui/contexts/active-page-sync';

it('opens details by keyboard and returns focus to the trigger on escape', async () => {
  const user = userEvent.setup();
  render(<SyncStatus connection="connected" />);

  await user.tab();
  const trigger = screen.getByRole('button', {
    name: 'Sync details: Connected',
  });
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await user.keyboard('{Enter}');

  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('dialog', { name: 'Sync details' })).toBeVisible();
  expect(screen.getByText('No page status available')).toBeVisible();
  expect(screen.getByText('Edit status unavailable')).toBeVisible();
  expect(
    screen.getByRole('button', { name: 'Close sync details' })
  ).toHaveFocus();

  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it('shows a local body and queued edits independently of server connection', async () => {
  const user = userEvent.setup();
  const checkedAt = Date.parse('2026-12-15T01:24:00Z');
  render(
    <SyncStatus
      connection="disconnected"
      page={{ pageId: 'page', body: 'local', edits: 'pending', checkedAt }}
    />
  );

  await user.click(
    screen.getByRole('button', { name: /offline.*edits queued/i })
  );
  expect(screen.getByText('Sync disconnected')).toBeVisible();
  expect(
    screen.getByText('Showing a local copy. It may be out of date.')
  ).toBeVisible();
  expect(screen.getByText('Edits queued on this device')).toBeVisible();
  expect(document.querySelector('time')).toHaveAttribute(
    'datetime',
    '2026-12-15T01:24:00.000Z'
  );
});

it('keeps retry scoped to the current page and hides it after access is lost', async () => {
  const user = userEvent.setup();
  const retry = vi.fn();
  const { rerender } = render(
    <SyncStatus
      connection="connected"
      page={{ pageId: 'page', body: 'failed', edits: 'unknown', retry }}
    />
  );
  await user.click(screen.getByRole('button', { name: /body unavailable/i }));
  await user.click(screen.getByRole('button', { name: 'Check page again' }));
  expect(retry).toHaveBeenCalledTimes(1);

  rerender(
    <SyncStatus
      connection="connected"
      page={{
        pageId: 'page',
        body: 'denied',
        edits: 'pending',
        checkedAt: 50,
        retry,
      }}
    />
  );
  expect(
    screen.getByText('Page unavailable', { selector: 'dd' })
  ).toBeVisible();
  expect(screen.getByText('Edit status unavailable')).toBeVisible();
  expect(
    screen.queryByRole('button', { name: 'Check page again' })
  ).not.toBeInTheDocument();
  expect(document.querySelector('time')).toBeNull();
});

const Publish = ({ status }: { status: ActivePageSync }) => {
  const publish = usePublishPageSync();
  useEffect(() => {
    publish?.(status);
    return () => publish?.(null);
  }, [publish, status]);
  return null;
};

const PageStatus = ({ pageId }: { pageId: string }) => (
  <SyncStatus connection="connected" page={useActivePageSync(pageId)} />
);

it('reads only the current route page and keeps its status when another publisher closes', () => {
  const page: ActivePageSync = {
    pageId: 'page',
    body: 'loading',
    edits: 'clear',
  };
  const modal: ActivePageSync = {
    pageId: 'modal',
    body: 'empty',
    edits: 'unknown',
  };
  const view = (pageId: string, showModal: boolean) => (
    <ActivePageSyncProvider>
      <PageStatus pageId={pageId} />
      <Publish status={page} />
      {showModal && <Publish status={modal} />}
    </ActivePageSyncProvider>
  );
  const { rerender } = render(view('page', true));
  expect(screen.getByRole('button', { name: /checking body/i })).toBeVisible();

  rerender(view('page', false));
  expect(screen.getByRole('button', { name: /checking body/i })).toBeVisible();

  rerender(view('different-page', false));
  expect(
    screen.getByRole('button', { name: 'Sync details: Connected' })
  ).toBeVisible();
});

it('says that it is not up to date, also for a page that is there', () => {
  const page = { pageId: 'page', body: 'ready', edits: 'clear' } as const;
  const { rerender } = render(
    <SyncStatus connection="disconnected" page={page} />
  );
  const badge = () => screen.getByRole('button').getAttribute('aria-label');
  expect(badge()).toBe('Sync details: Checking connection…');
  rerender(<SyncStatus connection="disconnected" page={page} isOutdated />);
  expect(badge()).toBe('Sync details: Not up to date');
  rerender(<SyncStatus connection="connected" page={page} isOutdated />);
  expect(badge()).toBe('Sync details: Not up to date');
  rerender(<SyncStatus connection="connected" page={page} />);
  expect(badge()).toBe('Sync details: Connected');
});
