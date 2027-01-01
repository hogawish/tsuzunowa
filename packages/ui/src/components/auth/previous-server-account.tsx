import { eq, useLiveQuery } from '@tanstack/react-db';
import { useNavigate } from '@tanstack/react-router';

import { Server } from '@colanode/client/types';
import { collections } from '@colanode/ui/collections';
import { AuthServerGate } from '@colanode/ui/components/auth/auth-server-gate';
import { Login } from '@colanode/ui/components/auth/login';
import {
  countUnsent,
  RemoveDeviceData,
} from '@colanode/ui/components/auth/remove-device-data';
import { Button } from '@colanode/ui/components/ui/button';
import { useQuery } from '@colanode/ui/hooks/use-query';
import { getAccountWorkspaceUserId } from '@colanode/ui/routes/utils';

/** Says what never reached the earlier server, and that it is still here. */
const KeptUnsent = ({ accountId }: { accountId: string }) => {
  const { data, isPending } = useQuery(
    { type: 'account.unsent.changes', accountId },
    { gcTime: 0, retry: false, refetchInterval: 2000 }
  );
  if (isPending || (data && !data.edits && !data.files && !data.values))
    return null;
  return (
    <p role="status" className="text-sm font-medium">
      {data
        ? `Never sent to the server: ${countUnsent(data)}. This stays on this device until you remove it.`
        : 'Could not check for unsent edits. What is saved on this device stays until you remove it.'}
    </p>
  );
};

/**
 * Shown instead of what a device saved from a server, when another one may
 * answer at its address now. The person signs in as on a new device.
 */
export const PreviousServerAccount = ({
  accountId,
  email,
  server,
  isReplaced,
}: {
  accountId: string;
  email: string;
  server: Server;
  isReplaced: boolean;
}) => {
  const navigate = useNavigate();
  const accounts = useLiveQuery(
    (q) =>
      q
        .from({ accounts: collections.accounts })
        .where(({ accounts }) => eq(accounts.server, server.domain)),
    [server.domain]
  ).data;
  const signedIn = accounts.find((account) => account.token);

  return (
    <main className="grid flex-1 place-items-center px-6 py-12">
      <section className="w-full max-w-sm space-y-6">
        <div className="space-y-3 rounded-lg border bg-muted/40 p-4">
          <h1 className="font-semibold">
            {isReplaced
              ? 'This server was set up again'
              : 'Your earlier sign-in is not valid here'}
          </h1>
          <p className="text-sm text-muted-foreground">
            {isReplaced
              ? `${server.domain} is a different server now. What this device saved from the one before is not shown.`
              : `${server.domain} may have been set up again since you last used it. What this device saved is not shown until you sign in.`}
          </p>
          <KeptUnsent accountId={accountId} />
          <RemoveDeviceData accountId={accountId} email={email} isPrevious />
        </div>
        {signedIn ? (
          <Button
            className="w-full"
            onClick={() => {
              const userId = getAccountWorkspaceUserId(signedIn.id);
              void navigate(
                userId
                  ? { to: '/workspace/$userId', params: { userId } }
                  : { to: '/create' }
              );
            }}
          >
            Open your current workspace
          </Button>
        ) : (
          <AuthServerGate
            server={server}
            onLeave={() => void navigate({ to: '/auth/login' })}
          >
            <Login email={email} />
          </AuthServerGate>
        )}
      </section>
    </main>
  );
};
