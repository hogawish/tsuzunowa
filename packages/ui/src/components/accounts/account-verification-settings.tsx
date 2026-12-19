import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import {
  buildQueryKey,
  type AccountVerificationMode,
} from '@colanode/client/queries';
import { Button } from '@colanode/ui/components/ui/button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

const labels: Record<AccountVerificationMode, string> = {
  automatic: 'Automatic',
  email: 'Email verification',
  manual: 'Manual approval',
};

export const AccountVerificationSettings = ({
  accountId,
}: {
  accountId: string;
}) => {
  const [before, setBefore] = useState<number>();
  const [selection, setSelection] = useState<AccountVerificationMode>();
  const [confirm, setConfirm] = useState<{
    mode: AccountVerificationMode;
    version: number;
  }>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const base = { type: 'account.verification-settings', accountId } as const;
  const query = useQuery(before ? { ...base, before } : base, {
    retry: false,
    refetchInterval: 30_000,
  });
  const settings = query.data;
  const selected = selection ?? settings?.mode;
  return (
    <section className="space-y-4 border-b pb-6">
      <div className="flex items-start justify-between gap-3">
        <h3 className="text-xl font-semibold">Account verification mode</h3>
        <Button
          variant="outline"
          onClick={() => {
            setSelection(undefined);
            setConfirm(undefined);
            void query.refetch();
          }}
        >
          Refresh
        </Button>
      </div>
      {query.isError && (
        <p role="alert">Could not load account verification settings.</p>
      )}
      {settings && (
        <>
          <p>
            Current mode:{' '}
            <span className="font-medium">{labels[settings.mode]}</span>
          </p>
          <label className="block space-y-2 text-sm">
            Verification mode
            <select
              className="block rounded-md border bg-background p-2 text-sm"
              disabled={isPending || !!confirm}
              value={selected}
              onChange={(event) => {
                setSelection(event.target.value as AccountVerificationMode);
                setNotice(undefined);
                setError(undefined);
              }}
            >
              <option value="automatic">Automatic</option>
              <option value="email" disabled={!settings.emailAvailable}>
                Email verification
              </option>
              <option value="manual">Manual approval</option>
            </select>
          </label>
          <ul className="space-y-1 text-sm text-muted-foreground">
            <li>
              Automatic — new email registrations become active immediately.
            </li>
            <li>
              Email verification — email registrations require a verification
              code.
            </li>
            <li>
              Manual approval — new registrations require an active server
              operator to approve them.
            </li>
          </ul>
          {!settings.emailAvailable && (
            <p className="text-sm text-muted-foreground">
              Configure server email delivery to enable Email verification.
            </p>
          )}
          {!confirm && (
            <Button
              disabled={!selected || selected === settings.mode || isPending}
              onClick={() =>
                selected &&
                setConfirm({ mode: selected, version: settings.version })
              }
            >
              Review change
            </Button>
          )}
          {confirm && (
            <div className="space-y-3 rounded-md border p-3">
              <p className="font-medium">Change to {labels[confirm.mode]}?</p>
              <p className="text-sm text-muted-foreground">
                The server applies the new mode immediately. Existing account
                statuses are preserved; future authentication uses the new mode.
                Accounts still awaiting approval can be resolved by selecting
                Manual approval again.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={isPending}
                  onClick={() => {
                    setError(undefined);
                    setNotice(undefined);
                    void mutate({
                      input: {
                        type: 'account.verification-settings.change',
                        accountId,
                        mode: confirm.mode,
                        expectedVersion: confirm.version,
                      },
                      onSuccess: () => {
                        setConfirm(undefined);
                        setSelection(undefined);
                        setNotice('Verification mode updated.');
                        setBefore(undefined);
                        void query.refetch();
                        void client.invalidateQueries({
                          queryKey: [buildQueryKey(base)],
                        });
                        void client.invalidateQueries({
                          queryKey: [
                            buildQueryKey({
                              type: 'account.approvals',
                              accountId,
                              operation: 'pending',
                            }),
                          ],
                        });
                      },
                      onError: ({ message }) => {
                        setError(message);
                        setConfirm(undefined);
                        setSelection(undefined);
                        void query.refetch();
                      },
                    });
                  }}
                >
                  Confirm change
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setConfirm(undefined)}
                  disabled={isPending}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {notice && <p role="status">{notice}</p>}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          <div className="space-y-2 border-t pt-4">
            <h4 className="font-semibold">Verification mode history</h4>
            {settings.history.length === 0 && (
              <p className="text-sm text-muted-foreground">
                No changes recorded.
              </p>
            )}
            {settings.history.map((event) => (
              <div
                key={event.version}
                className="flex flex-wrap justify-between gap-2 border-b py-2 text-sm"
              >
                <span>
                  {labels[event.previous_mode]} → {labels[event.new_mode]}
                </span>
                <span>
                  Changed by {event.actor_name ?? event.actor_account_id}
                </span>
                <span>{new Date(event.changed_at).toLocaleString()}</span>
              </div>
            ))}
            <div className="flex gap-2">
              {before && (
                <Button variant="outline" onClick={() => setBefore(undefined)}>
                  First page
                </Button>
              )}
              {settings.nextCursor && (
                <Button
                  variant="outline"
                  onClick={() => setBefore(settings.nextCursor ?? undefined)}
                >
                  Next page
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
};
