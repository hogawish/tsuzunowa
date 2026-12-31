import { FolderInput, Globe, Laptop, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  LibraryBackup,
  LibraryError,
  LibraryErrorCode,
  LibraryManifest,
  LibraryMoved,
} from '@colanode/client/services';
import { ColorChoice } from '@colanode/tauri/components/color-choice';
import { KnownServer, LibraryApp } from '@colanode/tauri/services/start';
import { DeviceWorkspaces } from '@colanode/ui/components/libraries/device-workspace-mark';
import { LibraryBackups } from '@colanode/ui/components/libraries/library-backups';
import { MovedWorkspaces } from '@colanode/ui/components/libraries/moved-workspaces';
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
import { Input } from '@colanode/ui/components/ui/input';
import { Spinner } from '@colanode/ui/components/ui/spinner';
import {
  deviceWorkspace,
  serverWorkspace,
} from '@colanode/ui/lib/workspace-names';

const messages: Partial<Record<LibraryErrorCode, string>> = {
  damaged: 'This workspace is damaged and could not be opened.',
  invalid_archive: 'This file is not an exported workspace.',
  no_space: 'There is not enough space on this device.',
  in_use: 'This workspace is open in another window. Close it there first.',
  not_found: 'This workspace is no longer on this device.',
  too_new: 'This workspace needs a newer version of the app.',
  upgrade_failed:
    'This workspace could not be converted for this version. It was left as it was.',
};

const describe = (error: unknown) =>
  (error instanceof LibraryError && messages[error.code]) ||
  'Something went wrong. Please try again.';

/** What the app shows while no library is open. */
export const Libraries = ({ app }: { app: LibraryApp }) => {
  const [libraries, setLibraries] = useState<LibraryManifest[]>();
  const [name, setName] = useState('');
  const [folder, setFolder] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(app.failure);
  // A file whose library is on this PC already.
  const [known, setKnown] = useState<string>();
  const [backups, setBackups] = useState<LibraryBackup[]>([]);
  const [servers, setServers] = useState<KnownServer[] | null>(null);
  const [moved, setMoved] = useState<LibraryMoved[]>([]);

  useEffect(() => {
    app.libraries.list().then((found) => {
      setLibraries(found.sort((a, b) => a.name.localeCompare(b.name)));
    }, setFailure);
    app.libraries.listMoved().then(setMoved, setFailure);
    if (app.failedId)
      app.libraries.listBackups(app.failedId).then(setBackups, () => {});
  }, [app]);

  useEffect(() => {
    // Servers are added in a dialog, and a person comes back from there.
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

  const openMoved = ({ origin, url }: LibraryMoved) => {
    const server = servers?.find((server) => server.origin === origin);
    const opening = server
      ? app.openServer(server.id)
      : window.colanode.openExternalUrl(url);
    opening.catch(setFailure);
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
          <h1 className="text-2xl font-semibold">Workspaces</h1>
          <DeviceWorkspaces />
          <p className="text-sm text-muted-foreground">
            {deviceWorkspace.meaning}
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
              fate="The damaged workspace is set aside in the data folder and not removed."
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
                  <Laptop />
                  <span className="truncate">{name}</span>
                </Button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void enter(async () => {
              const { workspaceId } = await app.libraries.create(name);
              if (folder)
                await app.libraries.setCopies(workspaceId, {
                  isOn: true,
                  folder,
                });
              return workspaceId;
            });
          }}
        >
          <Input
            className="min-w-0 flex-1"
            aria-label="Name of the new workspace"
            autoFocus={app.isAsked}
            placeholder="Name of the new workspace"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? <Spinner /> : <Plus />}
            Create
          </Button>
          {!!name.trim() && (
            <div className="w-full space-y-1 text-sm">
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={folder !== null}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    if (checked === true)
                      void app.chooseFolder().then(setFolder, setFailure);
                    else setFolder(null);
                  }}
                />
                Copy to a folder every day
              </label>
              <p className="wrap-anywhere text-muted-foreground">
                {folder ??
                  'Pick a folder on another drive. Without a copy, it is lost if this device breaks.'}
              </p>
            </div>
          )}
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
        <MovedWorkspaces
          moved={moved}
          disabled={busy}
          onOpen={openMoved}
          onRestore={({ id }) =>
            void enter(async () => {
              await app.libraries.restoreMoved(id);
              return id;
            })
          }
          onDelete={({ id }) =>
            void enter(async () => {
              await app.libraries.deleteMoved(id);
              setMoved(await app.libraries.listMoved());
              return null;
            })
          }
        />
        <ColorChoice colors={app.colors} onChoose={app.chooseColors} />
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
              This workspace is on this device already
            </AlertDialogTitle>
            <AlertDialogDescription>
              The one in the file takes its place. What was written here after
              the file was made will no longer be shown. The workspace that is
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

/** Servers, which this window shows as well. */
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
    <section aria-label="Servers" className="flex flex-col gap-1 border-t pt-6">
      <h2 className="flex items-center gap-1.5 font-semibold">
        <Globe className="size-4" />
        {serverWorkspace.many}
      </h2>
      <p className="mb-1 text-sm text-muted-foreground">
        {serverWorkspace.meaning}
      </p>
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
        {servers.length > 0 ? 'Edit servers…' : 'Add a server…'}
      </Button>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          The server could not be opened. Please try again.
        </p>
      )}
    </section>
  );
};
