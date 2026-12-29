import { useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useState } from 'react';

import {
  buildQueryKey,
  type AccountSuspensionPage,
} from '@colanode/client/queries';
import { AccountStatus } from '@colanode/core';
import { Avatar } from '@colanode/ui/components/avatars/avatar';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@colanode/ui/components/ui/alert-dialog';
import { Button } from '@colanode/ui/components/ui/button';
import { Input } from '@colanode/ui/components/ui/input';
import { SpaceAdminWarning } from '@colanode/ui/components/workspaces/space-admin-warning';
import { useMutation } from '@colanode/ui/hooks/use-mutation';
import { useQuery } from '@colanode/ui/hooks/use-query';

type Account = AccountSuspensionPage['items'][number];

const describe = (account: Account) => {
  if (account.status === AccountStatus.Suspended) {
    const on = account.suspendedAt
      ? ` on ${new Date(account.suspendedAt).toLocaleString()}`
      : '';
    return `Suspended${on}${account.suspendedBy ? ` by ${account.suspendedBy}` : ''}`;
  }
  if (account.status === AccountStatus.Active)
    return account.isOperator ? 'Active · Server operator' : 'Active';
  return account.status === AccountStatus.Pending
    ? 'Has not signed up yet'
    : 'Waiting for verification';
};

export const AccountSuspensions = ({ accountId }: { accountId: string }) => {
  const [search, setSearch] = useState('');
  const [suspended, setSuspended] = useState(false);
  const [after, setAfter] = useState<string>();
  const [target, setTarget] = useState<Account>();
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();
  const client = useQueryClient();
  const { mutate, isPending } = useMutation();
  const input = {
    type: 'account.suspensions',
    accountId,
    search: useDeferredValue(search.trim()),
    suspended,
    after,
  } as const;
  const accounts = useQuery(input, { retry: false, gcTime: 0 });
  const page = accounts.data;

  const change = (account: Account, action: 'suspend' | 'resume') => {
    setNotice(undefined);
    setError(undefined);
    void mutate({
      input: {
        type: 'account.suspension',
        operatorAccountId: accountId,
        targetAccountId: account.id,
        action,
        ...(action === 'suspend' && account.onlyOwnerOf.length > 0
          ? { confirmOnlyOwner: true }
          : {}),
      },
      onSuccess: () => {
        setNotice(
          action === 'suspend'
            ? `${account.name} is suspended.`
            : `${account.name} can sign in again.`
        );
        void client.invalidateQueries({ queryKey: [buildQueryKey(input)] });
        void accounts.refetch();
      },
      onError: ({ message }) => {
        setError(message);
        void accounts.refetch();
      },
    });
  };

  return (
    <section className="space-y-4 border-b pb-6">
      <div>
        <h3 className="text-xl font-semibold">Account suspension</h3>
        <p className="text-sm text-muted-foreground">
          Suspend the account of someone who has left. They are signed out
          everywhere and cannot sign in until you resume the account. What they
          wrote stays.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Input
          type="search"
          aria-label="Search accounts"
          placeholder="Search by name or email"
          className="min-w-48 flex-1"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setAfter(undefined);
          }}
        />
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={suspended}
            onChange={(event) => {
              setSuspended(event.target.checked);
              setAfter(undefined);
            }}
          />
          Suspended only{page ? ` (${page.suspendedCount})` : ''}
        </label>
      </div>
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {accounts.isError && <p role="alert">Could not load accounts.</p>}
      {page?.items.length === 0 && (
        <p className="text-sm text-muted-foreground">No accounts match.</p>
      )}
      <ul className="space-y-3">
        {page?.items.map((account) => (
          <li key={account.id} className="flex items-center gap-3">
            <Avatar
              id={account.id}
              name={account.name}
              avatar={account.avatar}
            />
            <div className="min-w-0 grow break-words">
              <p className="text-sm font-medium leading-none">{account.name}</p>
              <p className="text-sm text-muted-foreground">{account.email}</p>
              <p className="text-xs text-muted-foreground">
                {describe(account)}
              </p>
            </div>
            {account.isSelf ? (
              <span className="text-sm text-muted-foreground">You</span>
            ) : account.status === AccountStatus.Suspended ? (
              <Button
                variant="outline"
                size="sm"
                disabled={isPending}
                aria-label={`Resume ${account.name}`}
                onClick={() => change(account, 'resume')}
              >
                Resume
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                disabled={isPending}
                aria-label={`Suspend ${account.name}`}
                onClick={() => setTarget(account)}
              >
                Suspend
              </Button>
            )}
          </li>
        ))}
      </ul>
      {(after || page?.nextCursor) && (
        <div className="flex gap-2">
          {after && (
            <Button variant="outline" onClick={() => setAfter(undefined)}>
              First page
            </Button>
          )}
          {page?.nextCursor && (
            <Button
              variant="outline"
              onClick={() => setAfter(page.nextCursor ?? undefined)}
            >
              Next page
            </Button>
          )}
        </div>
      )}
      {target && (
        <AlertDialog open onOpenChange={() => setTarget(undefined)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Suspend {target.name}?</AlertDialogTitle>
              <AlertDialogDescription asChild>
                <div className="space-y-2">
                  <p>{target.email}</p>
                  <p>
                    They are signed out on every device right away. Their Agent
                    keys and automatic Notion syncs end for good: resuming the
                    account does not bring them back.
                  </p>
                  {target.onlyOwnerOf.length > 0 && (
                    <div role="alert" className="text-destructive">
                      <p>
                        They are the only owner of these workspaces. Nobody else
                        can choose owners and admins there until you resume the
                        account:
                      </p>
                      <ul className="list-disc pl-5">
                        {target.onlyOwnerOf.map((workspace) => (
                          <li key={workspace.id}>{workspace.name}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <SpaceAdminWarning
                    count={target.onlyAdminOfSpaces}
                    until="you resume the account"
                  />
                </div>
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => change(target, 'suspend')}>
                {target.onlyOwnerOf.length > 0 ? 'Suspend anyway' : 'Suspend'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </section>
  );
};
