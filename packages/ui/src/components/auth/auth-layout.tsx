import { eq, useLiveQuery } from '@tanstack/react-db';
import { Outlet } from '@tanstack/react-router';
import { useState } from 'react';
import { toast } from 'sonner';

import { Server } from '@colanode/client/types';
import { collections } from '@colanode/ui/collections';
import { AuthCancel } from '@colanode/ui/components/auth/auth-cancel';
import { AuthFrame } from '@colanode/ui/components/auth/auth-frame';
import { AuthServer } from '@colanode/ui/components/auth/auth-server';
import { ServerAwaitingSetup } from '@colanode/ui/components/servers/server-awaiting-setup';
import { ServerNotice } from '@colanode/ui/components/servers/server-notice';
import { ServerRefusal } from '@colanode/ui/components/servers/server-refusal';
import { AuthContext } from '@colanode/ui/contexts/auth';
import { useMutation } from '@colanode/ui/hooks/use-mutation';

const AuthOutlet = ({
  server,
  onLeave,
}: {
  server: Server;
  onLeave: () => void;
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
    <AuthContext.Provider value={{ server }}>
      <Outlet />
    </AuthContext.Provider>
  );
};

export const AuthLayout = () => {
  const [server, setServer] = useState<Server | null>(null);

  return (
    <div className="relative flex min-h-screen w-full flex-col">
      <AuthCancel />
      <AuthFrame>
        {server ? (
          <AuthOutlet server={server} onLeave={() => setServer(null)} />
        ) : (
          <AuthServer onSelect={setServer} />
        )}
      </AuthFrame>
      <ServerRefusal domain={server?.domain} sticky />
      <ServerNotice domain={server?.domain} sticky />
    </div>
  );
};
