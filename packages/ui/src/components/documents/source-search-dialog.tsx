import { Link2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { SourceSearchPage } from '@colanode/client/queries';
import { parseNotionSourceUrl } from '@colanode/core';
import { SearchResultLink } from '@colanode/ui/components/documents/search-result-link';
import { Button } from '@colanode/ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from '@colanode/ui/components/ui/dialog';
import { Input } from '@colanode/ui/components/ui/input';
import { useHasServer } from '@colanode/ui/contexts/server';
import { useWorkspace } from '@colanode/ui/contexts/workspace';
const SourceSearchContents = () => {
  const { userId, accountId } = useWorkspace();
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
                  <SearchResultLink
                    target={r}
                    className="block rounded p-2 hover:bg-accent"
                    onOpen={() => {
                      reset();
                      setOpen(false);
                    }}
                  >
                    {r.name || 'Untitled'}{' '}
                    <span className="text-muted-foreground">{r.kind}</span>
                  </SearchResultLink>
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

export const SourceSearchDialog = () => {
  const { userId } = useWorkspace();
  if (!useHasServer()) return null;
  return <SourceSearchContents key={userId} />;
};
