import { LibraryBig, Plus } from 'lucide-react';
import { useEffect, useState } from 'react';

import {
  LibraryError,
  LibraryErrorCode,
  LibraryManifest,
} from '@colanode/client/services';
import { LibraryApp } from '@colanode/tauri/services/start';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { Spinner } from '@colanode/ui/components/ui/spinner';

const messages: Partial<Record<LibraryErrorCode, string>> = {
  damaged: 'This library is damaged and could not be opened.',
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

  useEffect(() => {
    app.libraries.list().then((found) => {
      setLibraries(found.sort((a, b) => a.name.localeCompare(b.name)));
    }, setFailure);
  }, [app]);

  const enter = async (find: () => Promise<string>) => {
    setBusy(true);
    setFailure(undefined);
    try {
      await app.enter(await find());
    } catch (error) {
      console.error('Could not open the library.', error);
      setFailure(error);
      setBusy(false);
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
      </div>
    </main>
  );
};
