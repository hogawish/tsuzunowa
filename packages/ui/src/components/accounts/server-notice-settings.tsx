import { useId, useState } from 'react';

import { type ServerNotice, serverNoticeSchema } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useServer } from '@colanode/ui/contexts/server';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

export const ServerNoticeSettings = ({ accountId }: { accountId: string }) => {
  const current = useServer().attributes?.notice;
  const { mutate, isPending } = useMutation();
  const messageId = useId();
  const [draft, setDraft] = useState<ServerNotice>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<ServerNotice>();
  if (!current) return null;
  const settings = saved && saved.version > current.version ? saved : current;
  // Keep what was typed when someone else saves first.
  const stale = draft !== undefined && draft.version !== settings.version;
  const shown = draft ?? settings;
  // A draft stays based on what it was started from, until one of the two is chosen.
  const change = (next: Partial<ServerNotice>) => {
    setDraft({ ...shown, ...next });
    setError(undefined);
  };
  return (
    <section className="space-y-4 border-b pb-6">
      <h3 className="text-xl font-semibold">Notice</h3>
      <p className="text-sm text-muted-foreground">
        Shown at the bottom of the screen to everyone on this server. Anyone who
        can reach the server can read it without signing in, so leave out
        anything confidential. Clear the message to hide it.
      </p>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!draft || stale) return;
          void mutate({
            input: {
              type: 'server.notice.change',
              accountId,
              message: draft.message.trim(),
              tone: draft.tone,
              expectedVersion: draft.version,
            },
            onSuccess: (result) => {
              setSaved(result);
              setDraft(undefined);
              setError(undefined);
            },
            onError: ({ message }) => setError(message),
          });
        }}
      >
        <div className="space-y-2">
          <label className="text-sm" htmlFor={messageId}>
            Message
          </label>
          <Input
            id={messageId}
            value={shown.message}
            maxLength={serverNoticeSchema.shape.message.maxLength ?? undefined}
            disabled={isPending}
            onChange={(event) => change({ message: event.currentTarget.value })}
          />
        </div>
        <label className="block space-y-2 text-sm">
          Style
          <select
            className="block rounded-md border bg-background p-2 text-sm"
            disabled={isPending}
            value={shown.tone}
            onChange={(event) =>
              change({ tone: event.target.value as ServerNotice['tone'] })
            }
          >
            <option value="info">Information</option>
            <option value="warning">Warning</option>
          </select>
        </label>
        <Button
          type="submit"
          disabled={
            isPending ||
            !draft ||
            stale ||
            (draft.message.trim() === settings.message &&
              draft.tone === settings.tone)
          }
        >
          Save notice
        </Button>
      </form>
      {stale ? (
        <div role="alert" className="space-y-2 text-sm">
          <p>
            Someone else changed the notice
            {settings.message ? ` to “${settings.message}”` : ' and hid it'}.
          </p>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => change({ version: settings.version })}
            >
              Keep mine
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setDraft(undefined)}
            >
              Use theirs
            </Button>
          </div>
        </div>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        saved &&
        !draft &&
        saved.version === settings.version && (
          <p role="status">
            {saved.message
              ? 'Notice saved. Others see it within about a minute.'
              : 'Notice hidden. It disappears for others within about a minute.'}
          </p>
        )
      )}
    </section>
  );
};
