import { useEffect, useState } from 'react';

import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { useWorkspace } from '@colanode/ui/contexts/workspace';

export const WorkspaceNotionSyncSettings = () => {
  const { userId } = useWorkspace();
  const [enabled, setEnabled] = useState(true),
    [interval, setInterval] = useState(300);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    void window.colanode
      .executeMutation({
        type: 'notion.migration',
        userId,
        action: 'sync.settings',
      })
      .then((r) => {
        if (!r.success) {
          setError(r.error.message);
          return;
        }
        setEnabled(r.output.enabled ?? true);
        setInterval(r.output.intervalSeconds ?? 300);
      });
  }, [userId]);
  return (
    <section className="space-y-3 border-t pt-4">
      <h2 className="text-lg font-semibold">Notion automatic field sync</h2>
      <p className="text-sm">
        Applies only to databases with a saved baseline and automatic sync
        enabled. Workspace pause stops automatic runs; database editors can
        still sync manually. New setups start OFF.
      </p>
      <label className="flex gap-2">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          disabled={busy}
        />
        Enable Workspace automatic sync
      </label>
      <label className="block">
        Interval in seconds (300 = 5 minutes)
        <Input
          type="number"
          min={60}
          max={86400}
          value={interval}
          onChange={(e) => setInterval(Number(e.target.value))}
          disabled={busy}
        />
      </label>
      <Button
        disabled={
          busy ||
          !Number.isInteger(interval) ||
          interval < 60 ||
          interval > 86400
        }
        onClick={async () => {
          setBusy(true);
          setError('');
          try {
            const r = await window.colanode.executeMutation({
              type: 'notion.migration',
              userId,
              action: 'sync.settings.update',
              settings: { enabled, intervalSeconds: interval },
            });
            if (!r.success) throw Error(r.error.message);
          } catch (cause) {
            setError(
              cause instanceof Error
                ? cause.message
                : 'Settings could not be saved.'
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        Save sync settings
      </Button>
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
