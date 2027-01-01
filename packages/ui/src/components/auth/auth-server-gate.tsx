import { eq, useLiveQuery } from '@tanstack/react-db';
import { ReactNode } from 'react';
import { toast } from 'sonner';

import { Server } from '@colanode/client/types';
import { collections } from '@colanode/ui/collections';
import { ServerAwaitingSetup } from '@colanode/ui/components/servers/server-awaiting-setup';
import { AuthContext } from '@colanode/ui/contexts/auth';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

/** The sign-in screens for a server, once somebody can sign in there. */
export const AuthServerGate = ({
  server,
  onLeave,
  children,
}: {
  server: Server;
  onLeave: () => void;
  children: ReactNode;
}) => {
  const { mutate, isPending } = useMutation();
  // The chosen server is a copy from before its settings were read again.
  const awaitingSetup = useLiveQuery(
    (q) =>
      q
        .from({ servers: collections.servers })
        .where(({ servers }) => eq(servers.domain, server.domain))
        .select(({ servers }) => ({
          awaitingSetup: servers.attributes.awaitingSetup,
        }))
        .findOne(),
    [server.domain]
  ).data?.awaitingSetup;

  if (awaitingSetup)
    return (
      <ServerAwaitingSetup
        isChecking={isPending}
        onCheck={() =>
          mutate({
            input: { type: 'server.sync', domain: server.domain },
            onError: (error) => toast.error(error.message),
          })
        }
        onLeave={onLeave}
      />
    );

  return (
    <AuthContext.Provider value={{ server }}>{children}</AuthContext.Provider>
  );
};
