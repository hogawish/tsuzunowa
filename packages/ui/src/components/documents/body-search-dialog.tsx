import { Search } from 'lucide-react';
import { FormEvent, useEffect, useRef, useState } from 'react';

import { BodySearchPage } from '@colanode/client/queries';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { Link } from '@colanode/ui/components/ui/link';
import { useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const BodySearchDialog = () => {
  const server = useServer();
  const [open, setOpen] = useState(false);
  if (!server.attributes?.bodySearch) return null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Search page and record contents"
        >
          <Search className="size-4" />
        </Button>
      </DialogTrigger>
      {open && (
        <BodySearchContents
          key={
            server.attributes?.chatEnabled === false
              ? 'chat-disabled'
              : 'chat-enabled'
          }
          close={() => setOpen(false)}
        />
      )}
    </Dialog>
  );
};

const BodySearchContents = ({ close }: { close: () => void }) => {
  const { userId, workspaceId, accountId } = useWorkspace();
  const request = useRef(0);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState<BodySearchPage | null>();
  const [online, setOnline] = useState(navigator.onLine);

  useEffect(() => {
    const reset = () => {
      request.current++;
      setPage(undefined);
      setLoading(false);
    };
    const onConnectivityChange = () => {
      reset();
      setOnline(navigator.onLine);
    };
    window.addEventListener('online', onConnectivityChange);
    window.addEventListener('offline', onConnectivityChange);
    const subscription = window.eventBus.subscribe((event) => {
      if (
        (event.type === 'collaboration.deleted' ||
          event.type === 'workspace.deleted' ||
          event.type === 'workspace.updated' ||
          event.type === 'node.deleted') &&
        event.workspace.userId === userId
      ) {
        reset();
      }
      if (
        event.type === 'account.connection.message.received' &&
        event.accountId === accountId &&
        event.message.type === 'workspace.updated' &&
        event.message.workspaceId === workspaceId
      )
        reset();
    });
    return () => {
      request.current++;
      window.eventBus.unsubscribe(subscription);
      window.removeEventListener('online', onConnectivityChange);
      window.removeEventListener('offline', onConnectivityChange);
    };
  }, [userId, accountId, workspaceId]);

  const search = async (cursor?: string) => {
    const id = ++request.current;
    setLoading(true);
    setPage(undefined);
    try {
      const response = await window.colanode.executeQuery({
        type: 'body.search',
        userId,
        query: query.trim(),
        cursor,
      });
      if (id === request.current) setPage(response);
    } catch {
      if (id === request.current) setPage(null);
    } finally {
      if (id === request.current) setLoading(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (online && !loading && query.trim().length >= 2) void search();
  };

  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Search contents</DialogTitle>
        <DialogDescription>
          Search page and database record text in this workspace. Requires a
          server connection.
        </DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} className="flex gap-2">
        <Input
          autoFocus
          aria-label="Text to search for"
          maxLength={120}
          value={query}
          onChange={(event) => {
            request.current++;
            setLoading(false);
            setPage(undefined);
            setQuery(event.target.value);
          }}
        />
        <Button
          type="submit"
          disabled={!online || loading || query.trim().length < 2}
        >
          Search
        </Button>
      </form>
      {!online && <p role="status">Content search is unavailable offline.</p>}
      {loading && <p role="status">Searching…</p>}
      {page === null && <p role="status">Search is unavailable. Try again.</p>}
      {page && (
        <>
          {page.results.length === 0 && (
            <p role="status">
              {page.nextCursor
                ? 'No matches in this batch.'
                : 'No more matches.'}
            </p>
          )}
          <ul className="max-h-80 space-y-2 overflow-auto">
            {page.results.map((result) => {
              const content = (
                <>
                  <span className="font-medium">
                    {result.name ?? 'Untitled'}
                  </span>
                  <span className="block break-words text-sm text-muted-foreground">
                    {result.snippet}
                  </span>
                </>
              );
              const linkProps = {
                onClick: close,
                className: 'block rounded-md p-2 hover:bg-accent',
              };
              return (
                <li key={result.id}>
                  {result.folderShareOnly && result.kind === 'page' ? (
                    <Link
                      {...linkProps}
                      to="/workspace/$userId/shared/$pageId"
                      params={{ userId, pageId: result.id }}
                      mask={{
                        to: '/$workspaceId/shared/$pageId',
                        params: { workspaceId, pageId: result.id },
                      }}
                    >
                      {content}
                    </Link>
                  ) : (
                    <Link
                      {...linkProps}
                      from="/workspace/$userId"
                      to="$nodeId"
                      params={{ userId, nodeId: result.id }}
                    >
                      {content}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
          {page.nextCursor && (
            <Button
              variant="outline"
              onClick={() => void search(page.nextCursor ?? undefined)}
            >
              Continue search
            </Button>
          )}
        </>
      )}
    </DialogContent>
  );
};
