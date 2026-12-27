import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useId, useState } from 'react';

import {
  resolveStorageLimits,
  STORAGE_CHOICE_NAMESPACE,
  parseStorageChoice,
  type StorageChoice,
} from '@colanode/client/lib';
import {
  type BrowserStorageClearResult,
  type WorkspaceStorageUsage,
} from '@colanode/client/types';
import { type ServerBrowserStorage } from '@colanode/core';
import { BreadcrumbItem } from '@colanode/ui/components/layouts/containers/breadcrumb-item';
import { Container } from '@colanode/ui/components/layouts/containers/container';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { Separator } from '@colanode/ui/components/ui/separator';
import { useApp } from '@colanode/ui/contexts/app';
import { useServer } from '@colanode/ui/contexts/server';
import { useMetadata } from '@colanode/ui/hooks/use-metadata';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { useStorageTitle } from '@colanode/ui/hooks/use-storage-title';
import { defaultIcons } from '@colanode/ui/lib/assets';
import {
  FILE_SIZES,
  formatStorage,
  listSizes,
  TEXT_SIZES,
} from '@colanode/ui/lib/storage-sizes';

const plural = (count: number, word: string) =>
  `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`;

const useDeviceWord = () =>
  useApp().type === 'web' ? 'this browser' : 'this device';

const totalOf = (usage: WorkspaceStorageUsage) =>
  usage.text.bytes + usage.files.bytes + usage.otherBytes + usage.freeBytes;

const Section = ({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) => (
  <section className="space-y-3">
    <div>
      <h2 className="text-2xl font-semibold tracking-tight">{title}</h2>
      <Separator className="mt-3" />
    </div>
    {children}
  </section>
);

const UsageRow = ({
  label,
  bytes,
  note,
}: {
  label: string;
  bytes: number;
  note?: string;
}) => (
  <div className="flex items-baseline justify-between gap-4 py-1.5">
    <dt>
      {label}
      {note && <span className="ml-2 text-muted-foreground">{note}</span>}
    </dt>
    <dd className="shrink-0 tabular-nums">{formatStorage(bytes)}</dd>
  </div>
);

const WorkspaceUsage = ({ usage }: { usage: WorkspaceStorageUsage }) => (
  <div className="rounded-md border p-4 text-sm">
    <div className="flex items-baseline justify-between gap-4">
      <div className="min-w-0">
        <h3 className="truncate font-medium">{usage.name}</h3>
        <p className="truncate text-xs text-muted-foreground">
          {usage.email} · {usage.server}
        </p>
      </div>
      <span className="shrink-0 text-base font-semibold tabular-nums">
        {formatStorage(totalOf(usage))}
      </span>
    </div>
    <dl className="mt-2 divide-y">
      <UsageRow
        label="Page text"
        note={plural(usage.text.pages, 'page')}
        bytes={usage.text.bytes}
      />
      <UsageRow
        label="Attachments"
        note={plural(usage.files.files, 'file')}
        bytes={usage.files.bytes}
      />
      <UsageRow
        label="Titles, database rows and search data"
        bytes={usage.otherBytes}
      />
      <UsageRow
        label="Empty room, used again before more is taken"
        bytes={usage.freeBytes}
      />
    </dl>
  </div>
);

/** What the browser says of the whole site. It rounds and pads the numbers. */
const BrowserEstimate = ({ measuredAt }: { measuredAt: number }) => {
  const [estimate, setEstimate] = useState<StorageEstimate>();
  useEffect(() => {
    let isCurrent = true;
    void navigator.storage?.estimate?.().then(
      (next) => {
        if (isCurrent) setEstimate(next);
      },
      () => {}
    );
    return () => {
      isCurrent = false;
    };
  }, [measuredAt]);
  if (estimate?.usage === undefined) return null;
  return (
    <p className="text-sm text-muted-foreground">
      The browser itself estimates about {formatStorage(estimate.usage)} for
      this site
      {estimate.quota
        ? `, and would let it grow to about ${formatStorage(estimate.quota)}`
        : ''}
      . That is a rough figure. It includes the app, its icons and other data
      that is not listed above.
    </p>
  );
};

const LimitSelect = ({
  label,
  value,
  disabled,
  onChange,
  children,
  description,
}: {
  label: string;
  value: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  children: ReactNode;
  description: string;
}) => {
  const id = useId();
  return (
    <div className="max-w-2xl space-y-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <select
        id={id}
        disabled={disabled}
        aria-describedby={`${id}-description`}
        className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:ring-2 focus-visible:ring-ring"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {children}
      </select>
      <p id={`${id}-description`} className="text-sm text-muted-foreground">
        {description}
      </p>
    </div>
  );
};

const lowered = (choice: number | undefined, max: number | null) =>
  choice && max !== null && choice > max
    ? ` You chose ${formatStorage(choice)}, and this server now allows ${formatStorage(max)}, so that is used.`
    : '';

const Limits = ({ policy }: { policy: ServerBrowserStorage }) => {
  const app = useApp();
  const server = useServer();
  const device = useDeviceWord();
  const [saved, setSaved] = useMetadata<StorageChoice>(
    STORAGE_CHOICE_NAMESPACE,
    server.domain
  );
  const choice = parseStorageChoice(saved);
  const standard = resolveStorageLimits(policy, {});
  const limits = resolveStorageLimits(policy, choice);
  const change = (next: StorageChoice) => {
    const merged = { ...choice, ...next };
    const isEmpty =
      merged.textBytes === undefined && merged.fileBytes === undefined;
    setSaved(isEmpty ? undefined : merged);
  };
  // Everywhere else every page is stored, whatever its size.
  const limitsText =
    app.type === 'web' && server.attributes.scopedDocumentSync === true;
  const textValue = choice.textBytes ? limits.text.bytes : undefined;
  const fileValue =
    choice.fileBytes === undefined
      ? undefined
      : choice.fileBytes === 0
        ? 0
        : (limits.files.bytes ?? undefined);

  return (
    <div className="space-y-5">
      <p className="max-w-2xl text-sm text-muted-foreground">
        These amounts are for each workspace on {server.name} in {device}, not
        for all of them together. What you opened last stays; the rest is
        removed within a minute and is fetched again when you open it.
      </p>
      {limitsText ? (
        <LimitSelect
          label="Page text"
          value={textValue === undefined ? '' : String(textValue)}
          onChange={(value) =>
            change({ textBytes: value ? Number(value) : undefined })
          }
          description={
            'Pages kept here open right away and can be read offline.' +
            lowered(choice.textBytes, policy.text.max)
          }
        >
          <option value="">
            Server default ({formatStorage(standard.text.bytes)}
            {standard.text.pages !== null &&
              `, up to ${standard.text.pages} pages`}
            )
          </option>
          {listSizes(TEXT_SIZES, policy.text.max, textValue).map((size) => (
            <option key={size} value={size}>
              {formatStorage(size)}
            </option>
          ))}
        </LimitSelect>
      ) : (
        <p className="max-w-2xl text-sm text-muted-foreground">
          The text of every page you can open is stored in {device}, so there is
          no amount to choose for it.
        </p>
      )}
      {policy.files.keep ? (
        <LimitSelect
          label="Attachments"
          value={fileValue === undefined ? '' : String(fileValue)}
          onChange={(value) =>
            change({ fileBytes: value ? Number(value) : undefined })
          }
          description={
            (limits.files.keep
              ? `An attachment that you do not open for ${plural(limits.files.days, 'day')} is removed as well.`
              : 'Attachments still open, download and upload. They are fetched again each time.') +
            lowered(choice.fileBytes, policy.files.max)
          }
        >
          <option value="">
            Server default (
            {standard.files.bytes === null
              ? 'no limit on the total'
              : formatStorage(standard.files.bytes)}
            )
          </option>
          <option value="0">Do not keep attachments</option>
          {listSizes(FILE_SIZES, policy.files.max, fileValue).map((size) => (
            <option key={size} value={size}>
              {formatStorage(size)}
            </option>
          ))}
        </LimitSelect>
      ) : (
        <div className="max-w-2xl space-y-1.5 text-sm">
          <p className="font-medium">Attachments</p>
          <p className="text-muted-foreground">
            {server.name} is set not to keep attachments in browsers. They still
            open, download and upload, and are fetched again each time.
          </p>
        </div>
      )}
      <p className="max-w-2xl text-sm text-muted-foreground">
        Edits and attachments that have not reached the server always stay, even
        above these amounts. Titles and database rows are not limited, because
        lists and search need them.
      </p>
    </div>
  );
};

const describeKept = (result: BrowserStorageClearResult) => {
  const unsent = [
    result.unsentPages && plural(result.unsentPages, 'page'),
    result.unsentFiles && plural(result.unsentFiles, 'attachment'),
  ].filter(Boolean);
  const open = [
    result.openPages && plural(result.openPages, 'page'),
    result.openFiles && plural(result.openFiles, 'attachment'),
  ].filter(Boolean);
  return [
    unsent.length > 0 &&
      `Kept ${unsent.join(' and ')} with changes that have not reached the server.`,
    open.length > 0 &&
      `Kept ${open.join(' and ')} in use, here or in another tab.`,
    result.failedWorkspaces > 0 &&
      `${plural(result.failedWorkspaces, 'workspace')} could not be cleared completely. Try again.`,
  ].filter((line): line is string => !!line);
};

const ClearResult = ({ result }: { result: BrowserStorageClearResult }) => (
  <div role="status" className="space-y-1 text-sm">
    <p className="font-medium">Removed {formatStorage(result.freedBytes)}.</p>
    {describeKept(result).map((line) => (
      <p key={line}>{line}</p>
    ))}
  </div>
);

const ClearStorage = ({
  isClearing,
  result,
  onStarted,
}: {
  isClearing: boolean;
  result: BrowserStorageClearResult | null;
  onStarted: () => void;
}) => {
  const device = useDeviceWord();
  const queryClient = useQueryClient();
  const { mutate, isPending } = useMutation();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string>();

  const clear = () => {
    setError(undefined);
    // Attachments looked at a moment ago are remembered here for a while,
    // and would count as in use.
    queryClient.removeQueries({
      type: 'inactive',
      predicate: ({ state }) =>
        typeof state.data === 'object' &&
        state.data !== null &&
        'downloadStatus' in state.data,
    });
    void mutate({
      input: { type: 'browser.storage.clear' },
      onSuccess: () => {
        setOpen(false);
        onStarted();
      },
      onError: ({ message }) => {
        setOpen(false);
        setError(message);
      },
    });
  };

  return (
    <div className="max-w-2xl space-y-3">
      <p className="text-sm text-muted-foreground">
        Removes the page text and attachments that {device} keeps, for every
        workspace and account listed above. Nothing is deleted from the server.
      </p>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogTrigger asChild>
          <Button variant="outline" disabled={isClearing || isPending}>
            {isClearing ? 'Removing…' : 'Remove kept data'}
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove the data kept in {device}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Pages and attachments are fetched from the server again when you
              open them, and cannot be opened offline until then. This includes
              pages you chose to keep offline. Edits and attachments that have
              not reached the server stay, and so does what is open now. You
              stay signed in.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <Button disabled={isPending} onClick={clear}>
              Remove
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {!isClearing && result && <ClearResult result={result} />}
    </div>
  );
};

export const BrowserStorageContainer = () => {
  const title = useStorageTitle();
  const app = useApp();
  const server = useServer();
  const device = useDeviceWord();
  const policy = server.attributes.browserStorage;
  // A result from before this screen was opened is no news.
  const [started, setStarted] = useState(false);
  const usage = useQuery(
    { type: 'browser.storage.usage' },
    {
      gcTime: 0,
      retry: false,
      refetchInterval: (query) => (query.state.data?.clearing ? 1000 : false),
    }
  );
  const workspaces = usage.data?.workspaces ?? [];

  return (
    <Container
      type="full"
      breadcrumb={
        <BreadcrumbItem
          id="storage"
          avatar={defaultIcons.settings}
          name={title}
        />
      }
    >
      <div className="max-w-4xl space-y-8">
        <Section title={title}>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Tsuzunowa keeps what you opened in {device}, so that it opens
            quickly the next time and can be read offline.
          </p>
          <div className="flex items-center justify-between gap-4">
            <p className="text-sm font-medium">
              {usage.data &&
                `In use now: ${formatStorage(
                  workspaces.reduce((sum, item) => sum + totalOf(item), 0)
                )} in ${plural(workspaces.length, 'workspace')}`}
            </p>
            <Button
              variant="outline"
              size="sm"
              disabled={usage.isFetching}
              onClick={() => void usage.refetch()}
            >
              Measure again
            </Button>
          </div>
          {usage.isPending && (
            <p role="status" className="text-sm text-muted-foreground">
              Measuring…
            </p>
          )}
          {usage.isError && (
            <p role="alert" className="text-sm text-destructive">
              Could not measure what is in use. Try again.
            </p>
          )}
          {workspaces.map((item) => (
            <WorkspaceUsage key={item.userId} usage={item} />
          ))}
          {app.type === 'web' && (
            <BrowserEstimate measuredAt={usage.dataUpdatedAt} />
          )}
        </Section>

        <Section title="How much to keep">
          {policy ? (
            <Limits policy={policy} />
          ) : (
            <p className="max-w-2xl text-sm text-muted-foreground">
              {server.name} does not support choosing an amount yet. The usual
              amounts apply.
            </p>
          )}
        </Section>

        <Section title="Remove kept data">
          <ClearStorage
            isClearing={usage.data?.clearing ?? false}
            result={started ? (usage.data?.lastClear ?? null) : null}
            onStarted={() => {
              setStarted(true);
              void usage.refetch();
            }}
          />
        </Section>
      </div>
    </Container>
  );
};
