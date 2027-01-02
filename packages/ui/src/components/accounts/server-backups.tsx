import { type BackupRun, type BackupStatus, formatBytes } from '@colanode/core';
import { useQuery } from '@colanode/ui/hooks/use-query';

const muted = 'text-sm text-muted-foreground';
const at = (time: string) => new Date(time).toLocaleString();

const duration = (seconds: number) =>
  seconds < 60
    ? `${Math.round(seconds)} s`
    : seconds < 3600
      ? `${Math.round(seconds / 60)} min`
      : `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;

/** Days are named after the time they were taken, as the server's clock had it. */
const dayName = (day: string) =>
  `${day.slice(0, 10)} ${day.slice(11, 13)}:${day.slice(13, 15)}`;

const LastSuccess = ({ status }: { status: BackupStatus }) => {
  if (status.state === 'unreadable')
    return (
      <p role="alert" className="text-sm text-destructive">
        The record of the backup cannot be read, so it is not known whether the
        backup works. The server&apos;s log says more.
      </p>
    );
  const limit =
    status.maxAgeHours !== null && `${Math.round(status.maxAgeHours)} hours`;
  return (
    <>
      <p className="text-lg font-medium">
        {status.lastSuccessAt
          ? at(status.lastSuccessAt)
          : 'There is no complete backup yet.'}
      </p>
      {status.lastSuccessAt && (
        <p
          role={status.overdue ? 'alert' : undefined}
          className={status.overdue ? 'text-sm text-destructive' : muted}
        >
          {status.overdue
            ? `Too old: this is more than ${limit} ago.`
            : `Not older than ${limit}.`}
        </p>
      )}
    </>
  );
};

const Run = ({ run }: { run: BackupRun }) => (
  <>
    <tr className="border-t align-top">
      <td className="whitespace-nowrap py-2 pr-4">{at(run.finishedAt)}</td>
      <td className="py-2 pr-4">
        {run.result === 'success' ? (
          'Succeeded'
        ) : (
          <span className="text-destructive">Failed</span>
        )}
      </td>
      {[
        run.attachments?.toLocaleString(),
        run.sentBytes === null ? null : formatBytes(run.sentBytes, 1),
        run.seconds === null ? null : duration(run.seconds),
        run.pausedSeconds === null ? null : `${run.pausedSeconds} s`,
      ].map((value, index) => (
        <td
          key={index}
          className="whitespace-nowrap py-2 pr-4 text-right tabular-nums"
        >
          {value ?? '–'}
        </td>
      ))}
    </tr>
    {(run.error !== null || run.warnings.length > 0) && (
      <tr>
        <td colSpan={6} className="break-words pb-2">
          {run.error !== null && (
            <p className="text-destructive">{run.error}</p>
          )}
          {run.warnings.map((warning, index) => (
            <p key={index} className="text-muted-foreground">
              Attention: {warning}
            </p>
          ))}
        </td>
      </tr>
    )}
  </>
);

export const ServerBackups = ({ accountId }: { accountId: string }) => {
  const query = useQuery(
    { type: 'server.backups', accountId },
    { retry: false, gcTime: 0, refetchInterval: 300_000 }
  );
  const status = query.data;
  if (query.isError)
    return (
      <p role="alert" className="text-sm">
        Could not load the backups.
      </p>
    );
  if (!status) return <p className={muted}>Loading…</p>;
  return (
    <>
      <section className="space-y-2">
        <h3 className="font-semibold">Last complete backup</h3>
        <LastSuccess status={status} />
      </section>
      {status.runs.length > 0 && (
        <section className="space-y-3">
          <h3 className="font-semibold">History</h3>
          <div className="max-h-96 overflow-auto">
            <table className="w-full min-w-160 text-left text-sm">
              <thead className="sticky top-0 bg-background">
                <tr>
                  {['Finished', 'Result'].map((name) => (
                    <th key={name} className="py-2 pr-4 font-medium">
                      {name}
                    </th>
                  ))}
                  {['Attachments', 'Sent', 'Duration', 'Server paused'].map(
                    (name) => (
                      <th
                        key={name}
                        className="py-2 pr-4 text-right font-medium"
                      >
                        {name}
                      </th>
                    )
                  )}
                </tr>
              </thead>
              <tbody>
                {status.runs.map((run, index) => (
                  <Run key={index} run={run} />
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {status.lastSuccessAt && (
        <section className="space-y-3">
          <h3 className="font-semibold">Days that can be restored</h3>
          {status.days ? (
            <ul className="flex flex-wrap gap-2 text-sm tabular-nums">
              {status.days.map((day) => (
                <li key={day} className="rounded-md border px-2 py-1">
                  {dayName(day)}
                </li>
              ))}
            </ul>
          ) : (
            <p className={muted}>Listed after the next backup.</p>
          )}
        </section>
      )}
    </>
  );
};
