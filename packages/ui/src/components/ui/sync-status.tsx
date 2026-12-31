import { ChevronDown, X } from 'lucide-react';
import { PropsWithChildren, useId } from 'react';

import { Button } from '@colanode/ui/components/ui/button';
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTrigger,
} from '@colanode/ui/components/ui/popover';
import {
  SyncIndicator,
  SyncIndicatorState,
} from '@colanode/ui/components/ui/sync-indicator';
import type { ActivePageSync } from '@colanode/ui/contexts/active-page-sync';

type SyncStatusProps = {
  connection: 'checking' | 'connected' | 'disconnected';
  page?: ActivePageSync;
  workspaceState?: 'opening' | 'failed';
  /** What is on the screen may be older than what others have. */
  isOutdated?: boolean;
};

const connections = {
  checking: { kind: 'loading', message: 'Checking connection…' },
  connected: { kind: 'connected', message: 'Connected' },
  disconnected: { kind: 'offline', message: 'Sync disconnected' },
} satisfies Record<SyncStatusProps['connection'], SyncIndicatorState>;

const bodyDetails: Record<ActivePageSync['body'], string> = {
  loading: 'Checking page body…',
  waiting: 'Saved on the server. Waiting for the local copy.',
  unavailable: 'No usable copy available',
  empty: 'Confirmed empty',
  local: 'Showing a local copy. It may be out of date.',
  ready: 'Body available',
  failed: 'Could not read the page body',
  denied: 'Page unavailable',
};

const editDetails: Record<ActivePageSync['edits'], string> = {
  pending: 'Edits queued on this device',
  failed: 'Some edits failed to sync',
  clear: 'No queued edits',
  unknown: 'Edit status unavailable',
};

const tones: Record<SyncIndicatorState['kind'], string> = {
  connected:
    'border-emerald-600/20 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300',
  confirmed:
    'border-emerald-600/20 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300',
  loading: 'border-border bg-muted text-foreground',
  pending:
    'border-amber-600/25 bg-amber-500/10 text-amber-900 dark:text-amber-200',
  offline: 'border-border bg-muted text-foreground',
  failed: 'border-destructive/30 bg-destructive/10 text-destructive',
  local:
    'border-amber-600/25 bg-amber-500/10 text-amber-900 dark:text-amber-200',
};

const getBadge = ({
  connection,
  page,
  workspaceState,
  isOutdated,
}: SyncStatusProps): SyncIndicatorState => {
  if (workspaceState === 'opening') {
    return { kind: 'loading', message: 'Opening workspace…' };
  }
  if (workspaceState === 'failed') {
    return { kind: 'failed', message: 'Workspace unavailable' };
  }
  if (page?.body === 'denied')
    return { kind: 'failed', message: 'Page unavailable' };
  if (page?.edits === 'failed')
    return { kind: 'failed', message: 'Edit sync failed' };
  if (page?.edits === 'pending') {
    return {
      kind: 'pending',
      message:
        connection === 'disconnected'
          ? 'Offline · Edits queued'
          : 'Edits queued',
    };
  }
  if (page?.body === 'failed')
    return { kind: 'failed', message: 'Body unavailable' };
  if (page?.body === 'unavailable' && connection === 'disconnected') {
    return { kind: 'offline', message: 'Offline · Body unavailable' };
  }
  if (page?.body === 'unavailable')
    return { kind: 'failed', message: 'Body unavailable' };
  if (isOutdated) return { kind: 'local', message: 'Not up to date' };
  // It mostly comes back before anyone has to know.
  if (connection === 'disconnected') return connections.checking;
  if (connection === 'connected' && page?.body === 'waiting')
    return { kind: 'loading', message: 'Connected · Awaiting body' };
  if (connection === 'connected' && page?.body === 'loading') {
    return { kind: 'loading', message: 'Connected · Checking body' };
  }
  if (connection === 'connected' && page?.body === 'empty') {
    return { kind: 'confirmed', message: 'Connected · Body empty' };
  }
  return connections[connection];
};

const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

export const SyncStatus = (props: SyncStatusProps) => {
  const { connection, page, workspaceState } = props;
  const titleId = useId();
  const badge = getBadge(props);
  const checkedAt = page?.body !== 'denied' ? page?.checkedAt : undefined;
  const checkedDate = checkedAt === undefined ? undefined : new Date(checkedAt);
  const confirmTime = checkedDate && Number.isFinite(checkedDate.getTime());

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={`h-8 max-w-full gap-1.5 rounded-full shadow-none ${tones[badge.kind]}`}
          aria-label={`Sync details: ${badge.message}`}
        >
          <SyncIndicator
            {...badge}
            announce={false}
            className="shrink truncate gap-1.5 text-xs text-inherit [&>span]:truncate"
          />
          <ChevronDown aria-hidden="true" className="size-3 opacity-70" />
        </Button>
      </PopoverTrigger>
      <span className="sr-only" aria-live="polite" aria-atomic="true">
        {badge.message}
      </span>
      <PopoverContent
        align="end"
        sideOffset={8}
        collisionPadding={8}
        aria-labelledby={titleId}
        className="w-80 max-w-[calc(100vw-1rem)] rounded-xl p-4 shadow-lg"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-sm font-semibold">
            Sync details
          </h2>
          <PopoverClose asChild>
            <Button
              variant="ghost"
              size="icon"
              className="-mr-1 size-7"
              aria-label="Close sync details"
            >
              <X aria-hidden="true" className="size-4" />
            </Button>
          </PopoverClose>
        </div>
        <dl className="mt-2 divide-y text-sm">
          <div className="flex flex-col gap-0.5 py-2">
            <dt className="font-medium">Server connection</dt>
            <dd className="text-muted-foreground">
              {workspaceState === 'failed'
                ? 'Connection status unavailable'
                : connections[connection].message}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5 py-2">
            <dt className="font-medium">Page body</dt>
            <dd className="text-muted-foreground">
              {page ? bodyDetails[page.body] : 'No page status available'}
            </dd>
          </div>
          <div className="flex flex-col gap-0.5 py-2">
            <dt className="font-medium">Edits</dt>
            <dd className="text-muted-foreground">
              {
                editDetails[
                  page?.body === 'denied'
                    ? 'unknown'
                    : (page?.edits ?? 'unknown')
                ]
              }
            </dd>
          </div>
          <div className="flex flex-col gap-0.5 pt-2">
            <dt className="font-medium">Last server confirmation</dt>
            <dd className="text-muted-foreground">
              {confirmTime ? (
                <time dateTime={checkedDate.toISOString()}>
                  {dateFormat.format(checkedDate)}
                </time>
              ) : (
                'Unavailable'
              )}
            </dd>
          </div>
        </dl>
        {page?.retry && page.body !== 'denied' && (
          <Button
            variant="outline"
            size="sm"
            className="mt-4"
            onClick={page.retry}
          >
            Check page again
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
};

export const SyncStatusBar = ({ children }: PropsWithChildren) => (
  <div className="flex min-h-11 shrink-0 items-center justify-end border-b bg-background px-3 sm:px-4">
    {children}
  </div>
);
