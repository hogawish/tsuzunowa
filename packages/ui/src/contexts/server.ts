import { createContext, useContext } from 'react';

import { FeatureKey } from '@colanode/client/lib';
import { LIBRARY_DOMAIN, Server } from '@colanode/client/types';

interface ServerContext extends Server {
  supports(feature: FeatureKey): boolean;
}

export const ServerContext = createContext<ServerContext>({} as ServerContext);

export const useServer = () => useContext(ServerContext);

/** False in a library, which lives on this device only. */
export const useHasServer = () => useServer().domain !== LIBRARY_DOMAIN;

export const useChatEnabled = () =>
  useServer().attributes?.chatEnabled !== false;
