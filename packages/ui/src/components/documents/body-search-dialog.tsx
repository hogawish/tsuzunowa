import { Search } from 'lucide-react';
import { FormEvent, useEffect, useRef, useState } from 'react';

import { BodySearchPage } from '@colanode/client/queries';
import { SearchResultLink } from '@colanode/ui/components/documents/search-result-link';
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
import { useHasServer, useServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

const kindLabels = {
  page: 'Page',
  database: 'Database',
  record: 'Database row',
} satisfies Record<BodySearchPage['results'][number]['kind'], string>;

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
          canIncludeArchived={server.attributes?.archives === true}
          close={() => setOpen(false)}
        />
      )}
    </Dialog>
  );
};

const BodySearchContents = ({
  canIncludeArchived,
  close,
}: {
  canIncludeArchived: boolean;
  close: () => void;
}) => {
  const { userId, workspaceId, accountId } = useWorkspace();
  const hasServer = useHasServer();
  const request = useRef(0);
  const [query, setQuery] = useState('');
  const [archived, setArchived] = useState(false);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState<BodySearchPage | null>();
  const [connected, setConnected] = useState(navigator.onLine);
  const online = connected || !hasServer;

  useEffect(() => {
    const reset = () => {
      request.current++;
      setPage(undefined);
      setLoading(false);
    };
    const onConnectivityChange = () => {
      reset();
      setConnected(navigator.onLine);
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
        ...(archived && { archived: true }),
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
    if (online && !loading && query.trim()) void search();
  };

  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>Search</DialogTitle>
        <DialogDescription>
          Search this {hasServer ? 'workspace' : 'library'} by the names of
          pages, databases and rows, and by the text inside them. A single
          character searches names only.
          {hasServer && ' Requires a server connection.'}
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
        <Button type="submit" disabled={!online || loading || !query.trim()}>
          Search
        </Button>
      </form>
      {canIncludeArchived && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={archived}
            onChange={(event) => {
              request.current++;
              setLoading(false);
              setPage(undefined);
              setArchived(event.target.checked);
            }}
          />
          Include archived
        </label>
      )}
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
            {page.results.map((result) => (
              <li key={result.id}>
                <SearchResultLink
                  target={{
                    id: result.id,
                    kind: result.kind,
                    mode:
                      result.shared || result.folderShareOnly
                        ? 'shared'
                        : 'normal',
                    pageId: result.shared?.pageId ?? null,
                    databaseId: result.shared?.databaseId ?? null,
                  }}
                  className="block rounded-md p-2 hover:bg-accent"
                  onOpen={close}
                >
                  <span className="break-words font-medium">
                    {result.name ?? 'Untitled'}
                    {result.archived && (
                      <span className="font-normal text-muted-foreground">
                        {' '}
                        (archived)
                      </span>
                    )}
                  </span>
                  <span className="block break-words text-sm text-muted-foreground">
                    {result.snippet || kindLabels[result.kind]}
                  </span>
                </SearchResultLink>
              </li>
            ))}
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
