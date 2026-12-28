import { Outlet } from '@tanstack/react-router';
import { useState } from 'react';

import { Server } from '@colanode/client/types';
import { AuthCancel } from '@colanode/ui/components/auth/auth-cancel';
import { AuthServer } from '@colanode/ui/components/auth/auth-server';
import { ServerNotice } from '@colanode/ui/components/servers/server-notice';
import { ServerRefusal } from '@colanode/ui/components/servers/server-refusal';
import {
  TsuzunowaLogo,
  TsuzunowaWordmark,
} from '@colanode/ui/components/ui/logo';
import { AuthContext } from '@colanode/ui/contexts/auth';

export const AuthLayout = () => {
  const [server, setServer] = useState<Server | null>(null);

  return (
    <div className="relative flex min-h-screen w-full flex-col">
      <AuthCancel />
      <div className="w-full flex-1 flex lg:flex-row flex-col items-center justify-center lg:gap-40 gap-20">
        <div className="flex flex-col items-center justify-center bg-background px-6 py-12">
          <div className="flex flex-row items-center gap-3 lg:gap-4">
            <TsuzunowaLogo className="size-[90px] shrink-0 lg:size-[112px]" />
            <div>
              <h1 className="text-[42px] leading-none text-[#063B67] dark:text-[#FBF7F1] lg:text-[52px]">
                <span className="sr-only">Tsuzunowa</span>
                <TsuzunowaWordmark aria-hidden="true" />
              </h1>
              <p className="mt-3 text-lg text-muted-foreground">
                One original. <br /> Many ways to work together.
              </p>
            </div>
          </div>
        </div>

        <div className="w-96 max-w-xl flex flex-col items-center justify-center bg-background">
          {server ? (
            <AuthContext.Provider value={{ server }}>
              <Outlet />
            </AuthContext.Provider>
          ) : (
            <AuthServer onSelect={setServer} />
          )}
        </div>
      </div>
      <ServerRefusal domain={server?.domain} sticky />
      <ServerNotice domain={server?.domain} sticky />
    </div>
  );
};
