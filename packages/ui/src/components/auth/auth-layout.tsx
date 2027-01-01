import { Outlet } from '@tanstack/react-router';
import { useState } from 'react';

import { Server } from '@colanode/client/types';
import { AuthCancel } from '@colanode/ui/components/auth/auth-cancel';
import { AuthFrame } from '@colanode/ui/components/auth/auth-frame';
import { AuthServer } from '@colanode/ui/components/auth/auth-server';
import { AuthServerGate } from '@colanode/ui/components/auth/auth-server-gate';
import { ServerNotice } from '@colanode/ui/components/servers/server-notice';
import { ServerRefusal } from '@colanode/ui/components/servers/server-refusal';

export const AuthLayout = () => {
  const [server, setServer] = useState<Server | null>(null);

  return (
    <div className="relative flex min-h-screen w-full flex-col">
      <AuthCancel />
      <AuthFrame>
        {server ? (
          <AuthServerGate server={server} onLeave={() => setServer(null)}>
            <Outlet />
          </AuthServerGate>
        ) : (
          <AuthServer onSelect={setServer} />
        )}
      </AuthFrame>
      <ServerRefusal domain={server?.domain} sticky />
      <ServerNotice domain={server?.domain} sticky />
    </div>
  );
};
