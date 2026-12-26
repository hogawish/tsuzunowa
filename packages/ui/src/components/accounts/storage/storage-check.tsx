import type {
  ServerStorage as Storage,
  StorageCheck as Check,
} from '@colanode/core';
import { amountText } from '@colanode/ui/components/accounts/storage/storage-rules';
import { Button } from '@colanode/ui/components/ui/button';

export type StorageWork = 'check' | 'repair' | 'resume';

const files = (count: number) =>
  `${count.toLocaleString()} ${count === 1 ? 'file' : 'files'}`;

const errors: Record<string, string> = {
  STORAGE_NOT_CONNECTED:
    'The storage was not there. If it is a file server, it may not be mounted.',
  LINKED_TO_ANOTHER_SERVER: 'The storage belongs to another server.',
  FILE_BUSY: 'A file was in use. Try again.',
  AccessDenied:
    'The key of this server may not list what is in the storage. Allow that, then try again.',
};

const Result = ({ check, writes }: { check: Check; writes: boolean }) => {
  const { report, found, lost } = check;
  if (!report || !check.finishedAt) return null;
  const lostFiles = lost.reduce((sum, row) => sum + row.files, 0);
  return (
    <div className="space-y-2">
      <p>Checked {new Date(check.finishedAt).toLocaleString()}:</p>
      <ul className="list-disc space-y-1 pl-5">
        <li>{amountText(report.inPlace)} in place.</li>
        {found > 0 && (
          <li>
            {files(found)} no longer on this server, but in the storage. They
            cannot be opened until they are reconnected.
          </li>
        )}
        {lostFiles > 0 && (
          <li>
            {files(lostFiles)} missing from the storage or incomplete there.
            They cannot be opened. Look for them in a backup of the storage.
            <details className="mt-1">
              <summary className="cursor-pointer">Which files</summary>
              <ul className="space-y-1 pl-3">
                {lost.map((row) => (
                  <li key={row.workspaceId}>
                    {row.workspace ?? row.workspaceId}: {files(row.files)}
                    <span className="block font-mono text-xs break-all text-muted-foreground">
                      {row.fileIds.join(' ')}
                      {row.files > row.fileIds.length && ' …'}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          </li>
        )}
        {report.waiting.files > 0 && (
          <li>
            {amountText(report.waiting)} deleted by people, and still kept for a
            while.
          </li>
        )}
        {report.unknown.files > 0 && (
          <li>
            {amountText(report.unknown)} that this server does not know, such as
            files that were added after the backup. They stay in the storage.
            Nothing deletes them by itself.
          </li>
        )}
      </ul>
      {check.foreign && (
        <p role="alert">
          None of the files are from a workspace of this server. The storage
          belongs to another one, so this server cannot write to it.
        </p>
      )}
      {check.otherServer && !writes && (
        <p role="alert">
          Another server is changing this storage right now. If this is a test
          server or another copy, leave everything as it is. Otherwise stop the
          other server, then check again.
        </p>
      )}
    </div>
  );
};

/** What a storage holds compared with the database, and what to do about it. */
export const StorageCheck = ({
  storage,
  busy,
  onWork,
}: {
  storage: Storage;
  busy: boolean;
  onWork: (work: StorageWork) => void;
}) => {
  const { id, check, connection } = storage;
  const running = check?.state === 'running';
  const writes = storage.confirmed && !storage.stopReason;
  const button = (work: StorageWork, text: string, label: string) => (
    <Button
      variant="outline"
      size="sm"
      disabled={busy || running}
      onClick={() => onWork(work)}
      aria-label={label}
    >
      {text}
    </Button>
  );
  return (
    <div className="space-y-2">
      {running && check && (
        <p role="status">
          {check.task === 'repair'
            ? `Reconnecting files. ${files(check.found)} to go.`
            : `Checking. ${files(check.objects)} looked at so far.${
                writes
                  ? ''
                  : ' This takes at least four minutes, because it also watches whether another server is changing the storage.'
              }`}
        </p>
      )}
      {check?.state === 'cut_off' && (
        <p role="alert">The last check was cut off. Start it again.</p>
      )}
      {check?.error && (
        <p role="alert">
          The last check could not be finished.{' '}
          {errors[check.error] ?? `The storage said ${check.error}.`}
        </p>
      )}
      {check && !running && <Result check={check} writes={writes} />}
      <div className="flex flex-wrap gap-2">
        {(connection === 'ok' || storage.taken) &&
          button('check', 'Check storage', `Check ${id}`)}
        {!!check?.finishedAt &&
          check.found > 0 &&
          !check.foreign &&
          button(
            'repair',
            `Reconnect ${files(check.found)}`,
            `Reconnect files in ${id}`
          )}
        {storage.canResume &&
          button(
            'resume',
            'Let this server write',
            `Let this server write to ${id}`
          )}
      </div>
    </div>
  );
};
