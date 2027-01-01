import { AlertTriangle } from 'lucide-react';

import {
  formatBytes,
  type UsageLimit,
  type UsageOverview,
} from '@colanode/core';
import { cn } from '@colanode/ui/lib/utils';

const size = (bytes: number) => formatBytes(Math.round(bytes), 1);
const files = (count: number) =>
  `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'}`;

const levelBorder = (level: UsageLimit['level']) => ({
  'border-[#fbb315]': level === 'warning',
  'border-destructive': level === 'critical',
});

const limitLabels: Record<UsageLimit['id'], string> = {
  attachments: 'Limit for attachments',
  database: 'Limit for the database',
};

/** A limit that the operator chose. */
export const Limit = ({ limit }: { limit: UsageLimit }) => {
  const { id, level, usedBytes, limitBytes, usedPercent } = limit;
  const state =
    usedPercent >= 100
      ? ': reached'
      : { ok: '', warning: ': coming close', critical: ': almost reached' }[
          level
        ];
  return (
    <div
      role={level === 'ok' ? undefined : 'alert'}
      className={cn(
        'space-y-2 rounded-md border p-3 text-sm',
        levelBorder(level)
      )}
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium">
          {level !== 'ok' && <AlertTriangle className="size-4" aria-hidden />}
          {limitLabels[id] + state}
        </span>
        <span className="tabular-nums">
          {size(usedBytes)} of {size(limitBytes)} ({Math.floor(usedPercent)}%)
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className={cn('h-full rounded-full bg-[#257de0] dark:bg-[#338ced]', {
            'bg-[#fbb315] dark:bg-[#fbb315]': level === 'warning',
            'bg-destructive dark:bg-destructive': level === 'critical',
          })}
          style={{ width: `${Math.min(100, usedPercent)}%` }}
        />
      </div>
    </div>
  );
};

type Row = { label: string; bytes: number | null; detail: string };

const Rows = ({ rows }: { rows: Row[] }) =>
  rows.map(({ label, bytes, detail }) => (
    <tr key={label} className="border-t">
      <td className="py-1.5 pr-2">
        {label}
        <span className="block text-xs text-muted-foreground">{detail}</span>
      </td>
      <td className="py-1.5 pl-3 text-right align-top whitespace-nowrap tabular-nums">
        {bytes === null ? 'Not measured' : size(bytes)}
      </td>
    </tr>
  ));

export const StorageInUse = ({
  storage,
}: {
  storage: UsageOverview['storage'];
}) => {
  const { attachments, uploading, copyBytes, external, database, trash } =
    storage;
  const here: Row[] = [];
  const elsewhere: Row[] = [];
  if (storage.type === 'file') {
    here.push(
      {
        label: 'Attachments',
        bytes: attachments.bytes,
        detail: files(attachments.files),
      },
      {
        label: 'Unfinished uploads',
        bytes: uploading.bytes,
        detail: files(uploading.files),
      }
    );
    if (copyBytes > 0)
      here.push({
        label: 'Copies of moved attachments',
        bytes: copyBytes,
        detail: 'Already in external storage, not deleted here yet',
      });
  } else
    elsewhere.push({
      label: 'Attachments in object storage',
      bytes: attachments.bytes,
      detail: files(attachments.files),
    });
  here.push(
    {
      label: 'Database',
      bytes: database.bytes,
      detail: `${size(database.indexBytes)} of it indexes`,
    },
    {
      label: 'Write-ahead log of the database',
      bytes: database.logBytes,
      detail:
        database.logBytes === null
          ? 'The database account may not read this'
          : 'Belongs to the whole PostgreSQL, also when it has other databases',
    }
  );
  const trashed = trash && trash.files > 0 && (
    <p className="text-xs text-muted-foreground">
      {size(trash.bytes)} of the attachments ({files(trash.files)}) is in the
      trash until it expires.
    </p>
  );
  if (external)
    elsewhere.push({
      label: 'Attachments in external storage',
      bytes: external.bytes,
      detail: files(external.files),
    });
  elsewhere.push({
    label: 'Backups, container images and logs, files of Valkey',
    bytes: null,
    detail: 'The application cannot see them',
  });
  return (
    <section className="space-y-2" aria-label="Storage in use">
      <h4 className="text-lg font-semibold">Storage used by this Tsuzunowa</h4>
      <table className="w-full text-left text-sm">
        <tbody>
          <Rows rows={here} />
          <tr className="border-t font-semibold">
            <td className="py-1.5 pr-2">Total on this server, as measured</td>
            <td className="py-1.5 pl-3 text-right whitespace-nowrap tabular-nums">
              {size(here.reduce((sum, { bytes }) => sum + (bytes ?? 0), 0))}
            </td>
          </tr>
          <Rows rows={elsewhere} />
        </tbody>
      </table>
      {trashed}
      <p className="text-xs text-muted-foreground">
        Measured when this page was opened or refreshed. The total adds up the
        lines above it.
      </p>
    </section>
  );
};

const held = {
  attachments: 'the attachments',
  database: 'the database',
} as const;
const holding = (ids: (keyof typeof held)[]) =>
  ids.map((id) => held[id]).join(' and ');

export const FreeSpace = ({
  disks,
  unseen,
}: Pick<UsageOverview, 'disks' | 'unseen'>) => (
  <section className="space-y-2" aria-label="Free disk space">
    <h4 className="text-lg font-semibold">Free disk space</h4>
    {disks.map(({ holds, freeBytes, level }) => (
      <div
        key={holds.join()}
        role={level === 'ok' ? undefined : 'alert'}
        className={cn(
          'flex flex-wrap items-baseline justify-between gap-2 rounded-md border p-3 text-sm',
          levelBorder(level)
        )}
      >
        <span className="flex items-center gap-1.5">
          {level !== 'ok' && <AlertTriangle className="size-4" aria-hidden />}
          Disk that holds {holding(holds)}
        </span>
        <span className="font-semibold tabular-nums">
          Free: {size(freeBytes)}
          {
            {
              ok: '',
              warning: ', getting low',
              critical: ', almost none left',
            }[level]
          }
        </span>
      </div>
    ))}
    {unseen.length > 0 && (
      <p className="text-sm text-muted-foreground">
        Not measured for {holding(unseen)}. The application cannot see that
        disk.
      </p>
    )}
    <p className="text-xs text-muted-foreground">
      Uploads and the database stop when the disk is full. Anything else on the
      same disk uses this space too, so this is not a size of this Tsuzunowa.
    </p>
  </section>
);
