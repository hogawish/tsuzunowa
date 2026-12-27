import { AlertTriangle } from 'lucide-react';
import { type ReactNode, useState } from 'react';

import {
  formatBytes,
  type ServerStorage as Storage,
  type ServerStorageOverview,
} from '@colanode/core';
import {
  StorageCheck,
  type StorageWork,
} from '@colanode/ui/components/accounts/storage/storage-check';
import {
  amountText,
  StorageRules,
} from '@colanode/ui/components/accounts/storage/storage-rules';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { Checkbox } from '@colanode/ui/components/ui/checkbox';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const size = (bytes: number) => formatBytes(Math.round(bytes), 1);

const typeLabels: Record<NonNullable<Storage['type']>, string> = {
  file: 'Directory or file server',
  s3: 'S3-compatible',
  gcs: 'Google Cloud Storage',
  azure: 'Azure Blob Storage',
};

const readOnly =
  'This server moves nothing there and deletes nothing there, so that no file is lost. Files in it can still be opened, and new uploads stay on this server.';
const checkFirst =
  'If this is the server that people use, check the storage. Then this server can write to it again.';
const stopReasons: Record<string, string> = {
  NUMBER_IS_BEHIND: `Another server has used this storage since, or the database of this server was restored from a backup. ${readOnly} ${checkFirst}`,
  NUMBER_IS_TAKEN: `Another server is using this storage at the same time, perhaps one that runs on a copy of this database. ${readOnly} ${checkFirst}`,
  LINKED_TO_ANOTHER_SERVER: `This storage now belongs to another server. ${readOnly}`,
};

const problemLabels: Record<string, string> = {
  SIZE_MISMATCH: 'the file on this server does not have its recorded size',
  FILE_TOO_LARGE: 'the file is larger than the storage takes in one piece',
  CONTENT_MISMATCH: 'the copy was not the same as the file',
  STALLED: 'the copy stopped moving',
  STORAGE_NOT_CONNECTED: 'the storage was not there',
  FILE_BUSY: 'the file was in use',
  ENOSPC: 'the storage is full',
  EDQUOT: 'the storage is full',
  EACCES: 'this server may not write to the storage',
  EROFS: 'this server may not write to the storage',
  AccessDenied: 'this server may not write to the storage',
  InvalidAccessKeyId: 'the storage refused the key of this server',
  SignatureDoesNotMatch: 'the storage refused the key of this server',
};

const Warning = ({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) => (
  <div
    role="alert"
    className="space-y-1 rounded-md border border-destructive p-3 text-sm"
  >
    <p className="flex items-center gap-1.5 font-medium">
      <AlertTriangle className="size-4 shrink-0" aria-hidden />
      {title}
    </p>
    <div className="space-y-2">{children}</div>
  </div>
);

const DiskWarning = ({
  disk,
  storages,
}: {
  disk: NonNullable<ServerStorageOverview['disk']>;
  storages: Storage[];
}) => {
  if (!disk.uploadsWait) return null;
  const sameDisk = storages.filter(
    ({ onUploadDisk, waiting }) => onUploadDisk && waiting.files > 0
  );
  const room = `${size(disk.freeBytes)} is free on the disk of this server. New uploads start again once ${size(Math.max(0, disk.floorBytes - disk.freeBytes))} more is free.`;
  return disk.freeBytes + disk.freeable.bytes >= disk.floorBytes ? (
    <Warning title="New uploads are waiting for room">
      <p>
        {room} The server is still moving files away and deleting its own copies
        of moved files, which frees up to {size(disk.freeable.bytes)}. Uploads
        that are waiting start by themselves.
      </p>
    </Warning>
  ) : (
    <Warning title="New uploads have stopped until someone makes room">
      <p>
        {room}{' '}
        {disk.freeable.files > 0
          ? `This server can still free ${size(disk.freeable.bytes)} by itself, which is not enough.`
          : 'This server cannot free any room by itself.'}
      </p>
      {sameDisk.length > 0 && (
        <p>
          Files still wait to be moved to{' '}
          {sameDisk.map(({ id }) => id).join(', ')}, but that is on the same
          disk, so moving them frees no room.
        </p>
      )}
      <p>To make room, do one of these:</p>
      <ul className="list-disc space-y-1 pl-5">
        <li>
          If a storage below is not connected, or this server only reads from it
          although it should write, put that right.
        </li>
        <li>
          Delete pages or attachments that nobody needs. This frees the room of
          attachments that are on this server.
        </li>
        <li>Give this server a larger disk.</li>
      </ul>
      <p>
        A new rule does not help: files that are already here stay here. Turning
        external storage off lets uploads start again, but then the disk can
        fill up completely and stop the whole server.
      </p>
    </Warning>
  );
};

const StorageCard = ({
  storage,
  busy,
  hasIdentityDirectory,
  onSetUp,
}: {
  storage: Storage;
  busy: boolean;
  hasIdentityDirectory: boolean;
  onSetUp: (type: 'register' | StorageWork) => void;
}) => {
  const { id, type, movable, registered, stopReason, connection } = storage;
  const unconfirmed = movable && registered && !storage.confirmed;
  const status = !type
    ? 'Not configured'
    : !movable
      ? 'Read only'
      : !registered
        ? storage.taken
          ? 'Read only'
          : 'Not registered'
        : stopReason
          ? 'Stopped'
          : connection !== 'ok'
            ? 'Not connected'
            : unconfirmed
              ? 'Read only'
              : 'Connected';
  return (
    <li className="space-y-2 rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">
          {id}
          {type && (
            <span className="font-normal text-muted-foreground">
              {' '}
              · {typeLabels[type]} · Not encrypted by Tsuzunowa
            </span>
          )}
        </span>
        <span>{status}</span>
      </div>
      {!type && (
        <Warning title="This server has no configuration for this storage">
          <p>
            The files in it cannot be opened. Add the storage to the server
            configuration again, under the same name.
          </p>
        </Warning>
      )}
      {type && !movable && (
        <p className="text-muted-foreground">
          This version can open files in this kind of storage, but not move
          files there.
        </p>
      )}
      {stopReason && (
        <Warning title="This server has stopped changing this storage">
          <p>{stopReasons[stopReason] ?? `${stopReason}. ${readOnly}`}</p>
        </Warning>
      )}
      {unconfirmed && !stopReason && (
        <Warning title="This server only reads from this storage">
          <p>
            It has not been confirmed as the server that writes here, so it
            moves nothing there and deletes nothing there. That is right for a
            test server or any other copy. Files in the storage can still be
            opened, and new uploads stay on this server.
          </p>
          <p>
            If this is the server that people use, it was probably moved to
            another machine, or its identity directory was lost.
            {hasIdentityDirectory &&
              ' Then check the storage. If no other server is changing it, this one can write to it.'}
          </p>
        </Warning>
      )}
      {storage.taken && (
        <Warning title="This storage already belongs to a server">
          <p>
            If it is another server, use an empty place for this one. If this
            database was restored from before the storage was registered, check
            the storage. Then this server can write to it again.
          </p>
        </Warning>
      )}
      {movable && !hasIdentityDirectory && (!registered || unconfirmed) && (
        <p className="text-muted-foreground">
          Set <code>storage.transfer.identityDirectory</code> in the server
          configuration first. This server keeps the proof there that it may
          write.
        </p>
      )}
      {connection === 'marker_missing' && (
        <Warning title="This storage is not there">
          <p>
            The mark that this server left in it cannot be found. If it is a
            file server, it may not be mounted. Files in it cannot be opened for
            now. Once it is back, everything goes on by itself.
          </p>
        </Warning>
      )}
      {connection === 'unreachable' && (
        <Warning title="This storage does not answer">
          <p>
            Files in it cannot be opened for now. Check the connection and the
            key in the server configuration. Once it answers, everything goes on
            by itself.
          </p>
        </Warning>
      )}
      {storage.onUploadDisk && (
        <Warning title="This storage is on the same disk as the uploads">
          <p>
            Moving files there frees no room. If it should be a file server, it
            is probably not mounted.
          </p>
        </Warning>
      )}
      {(registered || storage.stored.files > 0) && (
        <p className="text-muted-foreground">
          Holds {amountText(storage.stored)}.
          {storage.waiting.files > 0 &&
            ` Waiting to be moved: ${amountText(storage.waiting)}.`}
          {storage.lastMovedAt &&
            ` Last file moved ${new Date(storage.lastMovedAt).toLocaleString()}.`}
        </p>
      )}
      {storage.problems.length > 0 && (
        <div>
          <p>Some files could not be moved. They are safe on this server.</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            {storage.problems.map(({ code, files, final }) => (
              <li key={code + final}>
                {files.toLocaleString()} {files === 1 ? 'file' : 'files'}:{' '}
                {problemLabels[code] ?? code}.{' '}
                {final
                  ? 'They stay on this server.'
                  : 'This server tries again by itself.'}
              </li>
            ))}
          </ul>
        </div>
      )}
      {movable && (registered || storage.taken) && (
        <StorageCheck storage={storage} busy={busy} onWork={onSetUp} />
      )}
      {movable && !registered && !storage.taken && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy || !hasIdentityDirectory}
          onClick={() => onSetUp('register')}
          aria-label={`Register ${id}`}
        >
          Register
        </Button>
      )}
    </li>
  );
};

type Confirm =
  | { type: 'on' | 'off' }
  | { type: 'register' | 'resume'; storage: Storage };
type Work = Confirm | { type: 'check' | 'repair'; storage: Storage };

const keyWarning = (
  <p className="font-medium text-foreground">
    Never give a test server a key that may write to this storage. Give it one
    that may only read, or leave the storage out of its configuration. Otherwise
    a test server that runs on a copy of this database could take the storage
    over, and delete files that people here still use.
  </p>
);

export const ServerStorage = ({ accountId }: { accountId: string }) => {
  const query = useQuery(
    { type: 'server.storage', accountId },
    {
      retry: false,
      refetchInterval: ({ state }) =>
        state.data?.storages.some(({ check }) => check?.state === 'running')
          ? 5000
          : 60_000,
    }
  );
  const { mutate, isPending } = useMutation();
  const [confirm, setConfirm] = useState<Confirm>();
  const [originalCannotWrite, setOriginalCannotWrite] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean }>();
  const [dirty, setDirty] = useState(false);
  const overview = query.data;

  const run = (confirm: Work) => {
    if (!overview) return;
    const [input, text] =
      'storage' in confirm
        ? ([
            confirm.type === 'resume'
              ? {
                  operation: confirm.type,
                  storageId: confirm.storage.id,
                  originalCannotWrite,
                }
              : { operation: confirm.type, storageId: confirm.storage.id },
            {
              register: `${confirm.storage.id} is registered.`,
              resume: `This server now writes to ${confirm.storage.id}.`,
              check: undefined,
              repair: undefined,
            }[confirm.type],
          ] as const)
        : ([
            {
              operation: 'save',
              enabled: confirm.type === 'on',
              rules: overview.rules,
              expectedVersion: overview.version,
            },
            `External storage is ${confirm.type}.`,
          ] as const);
    setNotice(undefined);
    void mutate({
      input: { type: 'server.storage.change', accountId, ...input },
      onSuccess: () => {
        setNotice(text ? { text } : undefined);
        void query.refetch();
      },
      onError: ({ message }) => {
        setNotice({ text: message, failed: true });
        void query.refetch();
      },
    });
  };

  const close = () => {
    setConfirm(undefined);
    setOriginalCannotWrite(false);
  };

  const registered = overview?.storages.some((storage) => storage.registered);
  const moves = overview?.rules.some((rule) => rule.storageId !== 'primary');
  return (
    <section className="space-y-6 border-b pb-6" aria-label="External storage">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <h3 className="text-xl font-semibold">
            External storage
            {overview && (
              <span className="ml-2 text-sm font-normal text-muted-foreground">
                {overview.enabled ? 'On' : 'Off'}
              </span>
            )}
          </h3>
          <p className="text-sm text-muted-foreground">
            Moves new attachments off the disk of this server once they have
            arrived. People open them as before. Attachments that are already
            here stay here.
          </p>
        </div>
        <Button variant="outline" onClick={() => void query.refetch()}>
          Refresh
        </Button>
      </div>
      {query.isError && (
        <p role="alert">Could not load the external storage settings.</p>
      )}
      {overview && (
        <>
          {overview.disk && (
            <DiskWarning disk={overview.disk} storages={overview.storages} />
          )}
          {overview.storages.length === 0 ? (
            <p role="status" className="rounded-md border p-3 text-sm">
              No external storage is set up. Add one under{' '}
              <code>storage.external</code> in the server configuration and
              restart the server. It then appears here.
            </p>
          ) : (
            <>
              <div className="space-y-3">
                <h4 className="font-medium">Storages</h4>
                <ul className="space-y-3">
                  {overview.storages.map((storage) => (
                    <StorageCard
                      key={storage.id}
                      storage={storage}
                      busy={isPending}
                      hasIdentityDirectory={overview.hasIdentityDirectory}
                      onSetUp={(type) =>
                        // These two change nothing in the storage.
                        type === 'check' || type === 'repair'
                          ? run({ type, storage })
                          : setConfirm({ type, storage })
                      }
                    />
                  ))}
                </ul>
              </div>
              <StorageRules
                accountId={accountId}
                overview={overview}
                onDirty={setDirty}
                onSaved={() => {
                  setNotice(undefined);
                  void query.refetch();
                }}
              />
              <div className="space-y-2">
                <Button
                  variant={overview.enabled ? 'outline' : 'default'}
                  disabled={
                    isPending ||
                    (!overview.enabled && (dirty || !registered || !moves))
                  }
                  onClick={() =>
                    setConfirm({ type: overview.enabled ? 'off' : 'on' })
                  }
                >
                  {overview.enabled
                    ? 'Turn off external storage'
                    : 'Turn on external storage'}
                </Button>
                {!overview.enabled && (dirty || !registered || !moves) && (
                  <p className="text-sm text-muted-foreground">
                    {!registered
                      ? 'Register a storage first.'
                      : dirty
                        ? 'Save the rules first.'
                        : 'Add a rule that names an external storage first.'}
                  </p>
                )}
              </div>
            </>
          )}
          {notice && (
            <p role={notice.failed ? 'alert' : 'status'}>{notice.text}</p>
          )}
          {overview.updatedAt && (
            <p className="text-xs text-muted-foreground">
              Settings last changed{' '}
              {new Date(overview.updatedAt).toLocaleString()}
              {overview.updatedBy && ` by ${overview.updatedBy}`}
            </p>
          )}
        </>
      )}
      <AlertDialog open={!!confirm} onOpenChange={(open) => !open && close()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.type === 'register'
                ? `Register ${confirm.storage.id}?`
                : confirm?.type === 'resume'
                  ? `Let this server write to ${confirm.storage.id}?`
                  : `Turn ${confirm?.type} external storage?`}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3 text-left">
                {confirm?.type === 'register' && (
                  <>
                    <p>
                      This server leaves a mark in the storage, so that no other
                      server can use it by mistake. Nothing is moved yet.
                    </p>
                    {confirm.storage.type === 'file' && (
                      <p>
                        If it is a file server, make sure that it is mounted
                        now.
                      </p>
                    )}
                    {keyWarning}
                  </>
                )}
                {confirm?.type === 'resume' && (
                  <>
                    <p className="font-medium text-foreground">
                      Never do this on a test server or another copy. It would
                      delete files that people still use.
                    </p>
                    <p>
                      Only one server can write to this storage. The server that
                      did until now can then only read, even if it is still
                      running. Do this only if this is the server that people
                      use.
                    </p>
                    <p>
                      The check found no other server at work. It cannot notice
                      one that is running but has lost its connection to the
                      storage. So first revoke the key of that server at the
                      storage, and give this one a new key. This server cannot
                      find out whether that was done.
                    </p>
                    <p>
                      This server then goes on moving files, and deletes files
                      that people deleted once their time has come. Files that
                      it does not know stay in the storage.
                    </p>
                    <label className="flex items-start gap-2 text-foreground">
                      <Checkbox
                        className="mt-0.5"
                        checked={originalCannotWrite}
                        onCheckedChange={(checked) =>
                          setOriginalCannotWrite(checked === true)
                        }
                      />
                      The server that wrote here until now can no longer write.
                      Its key was revoked, it will never run again, or it was
                      this very server.
                    </label>
                  </>
                )}
                {confirm?.type === 'on' && (
                  <>
                    {keyWarning}
                    <p>
                      Attachments that arrive from now on are moved as the rules
                      say. A backup of this server does not contain the files
                      that were moved, so the storage needs a backup of its own.
                    </p>
                  </>
                )}
                {confirm?.type === 'off' && (
                  <p>
                    New attachments then stay on this server. Files that were
                    moved stay where they are and can still be opened, so keep
                    the storage connected.
                  </p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              disabled={confirm?.type === 'resume' && !originalCannotWrite}
              onClick={() => {
                if (confirm) run(confirm);
                close();
              }}
            >
              {confirm?.type === 'register'
                ? 'Register'
                : confirm?.type === 'resume'
                  ? 'Let it write'
                  : `Turn ${confirm?.type}`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
};
