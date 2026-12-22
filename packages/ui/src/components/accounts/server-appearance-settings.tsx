import { useState } from 'react';

import type { ServerAppearance } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { useServer } from '@colanode/ui/contexts/server';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

export const ServerAppearanceSettings = ({
  accountId,
}: {
  accountId: string;
}) => {
  const current = useServer().attributes?.appearance;
  const { mutate, isPending } = useMutation();
  const [draft, setDraft] = useState<ServerAppearance>();
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<ServerAppearance>();
  if (!current) return null;
  const settings = saved && saved.version > current.version ? saved : current;
  const stale = draft && draft.version !== settings.version;
  return (
    <section className="space-y-4 border-b pb-6">
      <h3 className="text-xl font-semibold">Appearance</h3>
      <p className="text-sm text-muted-foreground">
        Applies to everyone on this server unless they choose their own theme in
        Appearance.
      </p>
      <label className="block space-y-2 text-sm">
        Default theme
        <select
          className="block rounded-md border bg-background p-2 text-sm"
          disabled={isPending}
          value={stale ? settings.theme : (draft?.theme ?? settings.theme)}
          onChange={(event) => {
            setDraft({
              theme: event.target.value as ServerAppearance['theme'],
              version: settings.version,
            });
            setError(undefined);
          }}
        >
          <option value="classic">Classic</option>
          <option value="tsuzunowa">Tsuzunowa</option>
        </select>
      </label>
      <Button
        disabled={
          isPending || !draft || stale || draft.theme === settings.theme
        }
        onClick={() => {
          if (!draft || stale) return;
          void mutate({
            input: {
              type: 'server.appearance.change',
              accountId,
              theme: draft.theme,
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
        Save default theme
      </Button>
      {stale ? (
        <p role="alert">
          The default theme changed. Review it and choose again.
        </p>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        saved &&
        !draft &&
        saved.version === settings.version && (
          <p role="status">Default theme saved.</p>
        )
      )}
    </section>
  );
};
