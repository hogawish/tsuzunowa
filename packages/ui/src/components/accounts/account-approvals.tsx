import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { buildQueryKey } from '@colanode/client/queries';
import { getWorkspaceRoleName, type WorkspaceRole } from '@colanode/core';
import { Button } from '@colanode/ui/components/ui/button';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

export const AccountApprovals = ({ accountId }: { accountId: string }) => {
  const [after, setAfter] = useState<string>();
  const [historyAfter, setHistoryAfter] = useState<string>();
  const [confirm, setConfirm] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const base = {
    type: 'account.approvals',
    accountId,
    operation: 'pending',
  } as const;
  const pending = useQuery(after ? { ...base, after } : base, {
    retry: false,
    refetchInterval: 30_000,
    gcTime: 0,
  });
  const history = useQuery(
    {
      type: 'account.approvals',
      accountId,
      operation: 'history',
      after: historyAfter,
    },
    { retry: false, gcTime: 0 }
  );
  const page =
    pending.data?.operation === 'pending' ? pending.data.page : undefined;
  const historyPage =
    history.data?.operation === 'history' ? history.data.page : undefined;
  return (
    <section className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xl font-semibold">Account approvals</h3>
          {page && (
            <p className="text-sm text-muted-foreground">
              {page.enabled
                ? `${page.count} registered accounts waiting for approval`
                : 'Manual verification is disabled.'}
            </p>
          )}
        </div>
        <Button variant="outline" onClick={() => void pending.refetch()}>
          Refresh
        </Button>
      </div>
      {page?.enabled && (
        <p className="text-sm text-muted-foreground">
          Confirm the identity of the registrant before approval. Manual email
          registration does not verify email ownership; approval permits sign-in
          and activates access through existing Workspace memberships and
          grants.
        </p>
      )}
      {pending.isError && <p role="alert">Could not load registrations.</p>}
      {page?.enabled &&
        page.items.map((account) => (
          <article className="space-y-2 rounded border p-3" key={account.id}>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 break-words">
                <p className="font-medium">{account.name}</p>
                <p className="text-sm">{account.email}</p>
                <p className="text-xs text-muted-foreground">
                  Registered or updated{' '}
                  {new Date(
                    account.updated_at ?? account.created_at
                  ).toLocaleString()}
                </p>
              </div>
              <Button
                variant="outline"
                disabled={isPending}
                onClick={() => setConfirm(account.id)}
              >
                Approve
              </Button>
            </div>
            <div className="text-sm">
              <p>Existing Workspace memberships</p>
              {account.memberships.length ? (
                <ul className="text-muted-foreground">
                  {account.memberships.map((membership) => (
                    <li key={membership.workspaceId}>
                      {membership.name} ·{' '}
                      {getWorkspaceRoleName(membership.role as WorkspaceRole)}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-muted-foreground">
                  No active Workspace memberships.
                </p>
              )}
            </div>
            {confirm === account.id && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm">
                  I have confirmed this registrant and intend to permit their
                  existing access.
                </span>
                <Button
                  disabled={isPending}
                  onClick={() => {
                    setError(undefined);
                    setNotice(undefined);
                    void mutate({
                      input: {
                        type: 'account.approval',
                        operatorAccountId: accountId,
                        targetAccountId: account.id,
                      },
                      onSuccess: () => {
                        setConfirm(undefined);
                        setNotice('Account approved.');
                        void client.invalidateQueries({
                          queryKey: [buildQueryKey(base)],
                        });
                        void pending.refetch();
                        void history.refetch();
                      },
                      onError: ({ message }) => {
                        setError(message);
                        void pending.refetch();
                      },
                    });
                  }}
                >
                  Confirm approve
                </Button>
                <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                  Cancel
                </Button>
              </div>
            )}
          </article>
        ))}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      {page?.enabled && (
        <div className="flex gap-2">
          {after && (
            <Button variant="outline" onClick={() => setAfter(undefined)}>
              First page
            </Button>
          )}
          {page.nextCursor && (
            <Button
              variant="outline"
              onClick={() => setAfter(page.nextCursor ?? undefined)}
            >
              Next page
            </Button>
          )}
        </div>
      )}
      <div className="space-y-2 border-t pt-4">
        <h4 className="font-semibold">Approval history</h4>
        {history.isError && (
          <p role="alert">Could not load approval history.</p>
        )}
        {historyPage?.items.map((event) => (
          <div
            className="flex flex-wrap justify-between gap-2 border-b py-2 text-sm"
            key={event.target_account_id}
          >
            <span>{event.target_name ?? event.target_account_id}</span>
            <span>Approved by {event.actor_name ?? event.approved_by}</span>
            <span>{new Date(event.approved_at).toLocaleString()}</span>
          </div>
        ))}
        <div className="flex gap-2">
          {historyAfter && (
            <Button
              variant="outline"
              onClick={() => setHistoryAfter(undefined)}
            >
              First page
            </Button>
          )}
          {historyPage?.nextCursor && (
            <Button
              variant="outline"
              onClick={() =>
                setHistoryAfter(historyPage.nextCursor ?? undefined)
              }
            >
              Next page
            </Button>
          )}
        </div>
      </div>
    </section>
  );
};
