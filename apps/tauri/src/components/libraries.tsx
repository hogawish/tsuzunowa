import { FolderInput, Globe, LibraryBig, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  LibraryBackup,
  LibraryError,
  LibraryErrorCode,
  LibraryManifest,
} from '@colanode/client/services';
import { KnownServer, LibraryApp } from '@colanode/tauri/services/start';
import { LibraryBackups } from '@colanode/ui/components/libraries/library-backups';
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
import { Input } from '@colanode/ui/components/ui/input';
import { Spinner } from '@colanode/ui/components/ui/spinner';

const messages: Partial<Record<LibraryErrorCode, string>> = {
  damaged: 'This library is damaged and could not be opened.',
  invalid_archive: 'This file is not an exported library.',
  no_space: 'There is not enough space on this PC.',
  in_use: 'This library is open in another window. Close it there first.',
  not_found: 'This library is no longer on this PC.',
  too_new: 'This library needs a newer version of the app.',
  upgrade_failed:
    'This library could not be converted for this version. It was left as it was.',
};

const describe = (error: unknown) =>
  (error instanceof LibraryError && messages[error.code]) ||
  'Something went wrong. Please try again.';

/** What the app shows while no library is open. */
export const Libraries = ({ app }: { app: LibraryApp }) => {
  const [libraries, setLibraries] = useState<LibraryManifest[]>();
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(app.failure);
  // A file whose library is on this PC already.
  const [known, setKnown] = useState<string>();
  const [backups, setBackups] = useState<LibraryBackup[]>([]);
  const [servers, setServers] = useState<KnownServer[] | null>(null);

  useEffect(() => {
    app.libraries.list().then((found) => {
      setLibraries(found.sort((a, b) => a.name.localeCompare(b.name)));
    }, setFailure);
    if (app.failedId)
      app.libraries.listBackups(app.failedId).then(setBackups, () => {});
  }, [app]);

  useEffect(() => {
    // Servers are added in another app, and a person comes back from there.
    const look = () => void app.listServers().then(setServers, () => {});
    look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [app]);

  const enter = async (find: () => Promise<string | null>) => {
    setBusy(true);
    setFailure(undefined);
    try {
      const id = await find();
      if (id) await app.enter(id);
      else setBusy(false);
    } catch (error) {
      console.error('Could not open the library.', error);
      setFailure(error);
      setBusy(false);
    }
  };

  const restore = async (): Promise<string | null> => {
    const source = await app.chooseLibrary();
    if (!source) return null;
    try {
      return (await app.restore(source, false)).id;
    } catch (error) {
      if (!(error instanceof LibraryError) || error.code !== 'already_exists')
        throw error;
      setKnown(source);
      return null;
    }
  };

  return (
    <main className="flex min-h-screen items-center justify-center bg-background p-6 text-foreground">
      <div className="flex w-full max-w-md flex-col gap-6">
        <div className="flex flex-col gap-2">
          <h1 className="text-2xl font-semibold">Libraries</h1>
          <p className="text-sm text-muted-foreground">
            A library is kept on this PC only. There is no copy anywhere else
            unless you make one.
          </p>
        </div>
        {!!failure && (
          <p role="alert" className="text-sm text-destructive">
            {describe(failure)}
          </p>
        )}
        {backups.length > 0 && (
          <div className="flex max-h-80 flex-col gap-2 overflow-y-auto">
            <p className="text-sm">
              You can go back to one of the copies the app has made of it:
            </p>
            <LibraryBackups
              backups={backups}
              fate="The damaged library is set aside in the data folder and not removed."
              onRestore={(name) =>
                enter(async () => {
                  await app.libraries.restoreBackup(app.failedId!, name);
                  return app.failedId;
                })
              }
            />
          </div>
        )}
        {!libraries && !failure && <Spinner />}
        {!!libraries?.length && (
          <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto">
            {libraries.map(({ id, name }) => (
              <li key={id}>
                <Button
                  variant="outline"
                  className="w-full justify-start"
                  disabled={busy}
                  onClick={() => void enter(async () => id)}
                >
                  <LibraryBig />
                  <span className="truncate">{name}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void enter(
              async () => (await app.libraries.create(name)).workspaceId
            );
          }}
        >
          <Input
            aria-label="Name of the new library"
            placeholder="Name of the new library"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? <Spinner /> : <Plus />}
            Create
          </Button>
        </form>
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => void enter(restore)}
        >
          <FolderInput />
          Restore from an exported file…
        </Button>
        {servers && <Servers servers={servers} open={app.openServer} />}
      </div>
      <AlertDialog
        open={!!known}
        onOpenChange={(open) => {
          if (!open) setKnown(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              This library is on this PC already
            </AlertDialogTitle>
            <AlertDialogDescription>
              The one in the file takes its place. What was written here after
              the file was made will no longer be shown. The library that is
              here now is set aside in the data folder and not removed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button
              onClick={() => {
                const source = known!;
                setKnown(undefined);
                void enter(async () => (await app.restore(source, true)).id);
              }}
            >
              Use the one in the file
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </main>
  );
};

/** Shared workspaces, which another app opens. */
const Servers = ({
  servers,
  open,
}: {
  servers: KnownServer[];
  open: LibraryApp['openServer'];
}) => {
  const [failed, setFailed] = useState(false);
  const start = (id?: string) => {
    setFailed(false);
    open(id).catch((error) => {
      console.error('Could not open the server.', error);
      setFailed(true);
    });
  };
  return (
    <section
      aria-label="Shared workspaces"
      className="flex flex-col gap-1 border-t pt-6"
    >
      {servers.map(({ id, origin }) => (
        <Button
          key={id}
          variant="outline"
          className="w-full justify-start"
          onClick={() => start(id)}
        >
          <Globe />
          <span className="truncate">{origin.replace('https://', '')}</span>
        </Button>
      ))}
      <Button variant="ghost" onClick={() => start()}>
        {servers.length > 0 ? 'Edit servers…' : 'Open a shared workspace…'}
      </Button>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          The server could not be opened. Please try again.
        </p>
      )}
    </section>
  );
};
