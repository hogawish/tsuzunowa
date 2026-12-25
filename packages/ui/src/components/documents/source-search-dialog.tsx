import { Link2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { SourceSearchPage } from '@colanode/client/queries';
import { parseNotionSourceUrl } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { Link } from '@colanode/ui/components/ui/link';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
const SourceSearchContents = () => {
  const { userId, workspaceId, accountId } = useWorkspace();
  const [open, setOpen] = useState(false),
    [url, setUrl] = useState(''),
    [busy, setBusy] = useState(false),
    [page, setPage] = useState<SourceSearchPage | null>();
  const sequence = useRef(0);
  const reset = () => {
    sequence.current++;
    setPage(undefined);
    setBusy(false);
  };
  useEffect(() => {
    if (!open) return;
    const subscription = window.eventBus.subscribe((e) => {
      if (
        ('workspace' in e &&
          e.workspace?.userId === userId &&
          [
            'workspace.updated',
            'workspace.deleted',
            'collaboration.deleted',
            'node.deleted',
          ].includes(e.type)) ||
        (e.type === 'account.connection.message.received' &&
          e.accountId === accountId &&
          e.message.type === 'workspace.updated')
      ) {
        sequence.current++;
        setPage(undefined);
        setBusy(false);
      }
    });
    return () => {
      sequence.current++;
      window.eventBus.unsubscribe(subscription);
    };
  }, [userId, accountId, open]);
  const search = async (after?: string) => {
    const id = ++sequence.current;
    setBusy(true);
    setPage(undefined);
    try {
      const result = await window.colanode.executeQuery({
        type: 'source.search',
        userId,
        url: parseNotionSourceUrl(url)!.lookupUrl,
        after,
      });
      if (id === sequence.current) setPage(result);
    } catch {
      if (id === sequence.current) setPage(null);
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        reset();
        setOpen(v);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Find by source URL">
          <Link2 className="size-4" />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>Find by source URL</DialogTitle>
        <DialogDescription>
          Paste a Notion page or database URL. Searches saved origins in this
          Workspace without contacting Notion.
        </DialogDescription>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (parseNotionSourceUrl(url) && !busy) void search();
          }}
        >
          <Input
            aria-label="Source URL"
            maxLength={2048}
            value={url}
            onChange={(e) => {
              reset();
              setUrl(e.target.value);
            }}
          />
          <Button disabled={busy || !parseNotionSourceUrl(url)}>Search</Button>
        </form>
        {url && !parseNotionSourceUrl(url) && (
          <p role="status">Enter a valid HTTPS Notion page or database URL.</p>
        )}
        {busy && <p role="status">Searching…</p>}
        {page === null && (
          <p role="status">Search is unavailable. Try again.</p>
        )}
        {page && (
          <>
            <ul className="max-h-80 overflow-auto">
              {page.results.map((r) => (
                <li key={r.id}>
                  <SourceResultLink
                    result={r}
                    userId={userId}
                    workspaceId={workspaceId}
                    close={() => {
                      reset();
                      setOpen(false);
                    }}
                  />
                </li>
              ))}
            </ul>
            {!page.results.length && (
              <p role="status">No accessible matches.</p>
            )}
            {page.nextCursor && (
              <Button onClick={() => void search(page.nextCursor!)}>
                Continue search
              </Button>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
};

const SourceResultLink = ({
  result: r,
  userId,
  workspaceId,
  close,
}: {
  result: SourceSearchPage['results'][number];
  userId: string;
  workspaceId: string;
  close: () => void;
}) => {
  const props = {
    className: 'block rounded p-2 hover:bg-accent',
    onClick: close,
  };
  const children = (
    <>
      {r.name || 'Untitled'}{' '}
      <span className="text-muted-foreground">{r.kind}</span>
    </>
  );
  if (r.mode === 'normal')
    return (
      <Link
        {...props}
        to="/workspace/$userId/$nodeId"
        params={{ userId, nodeId: r.id }}
        mask={{
          to: '/$workspaceId/$nodeId',
          params: { workspaceId, nodeId: r.id },
        }}
      >
        {children}
      </Link>
    );
  if (r.kind === 'page')
    return (
      <Link
        {...props}
        to="/workspace/$userId/shared/$pageId"
        params={{ userId, pageId: r.id }}
        mask={{
          to: '/$workspaceId/shared/$pageId',
          params: { workspaceId, pageId: r.id },
        }}
      >
        {children}
      </Link>
    );
  const databaseId = r.kind === 'database' ? r.id : r.databaseId;
  if (!r.pageId || !databaseId) return null;
  const search = r.kind === 'record' ? { record: r.id } : {};
  return (
    <Link
      {...props}
      to="/workspace/$userId/shared/$pageId/database/$databaseId"
      params={{ userId, pageId: r.pageId, databaseId }}
      search={search}
      mask={{
        to: '/$workspaceId/shared/$pageId/database/$databaseId',
        params: { workspaceId, pageId: r.pageId, databaseId },
        search,
      }}
    >
      {children}
    </Link>
  );
};

export const SourceSearchDialog = () => {
  const { userId } = useWorkspace();
  if (!useHasServer()) return null;
  return <SourceSearchContents key={userId} />;
};
