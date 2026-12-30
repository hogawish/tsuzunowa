import { ServerConfig, serverConfigSchema } from '@colanode/core';

/** Null when the address does not answer as a server. */
export const readServerConfig = async (
  url: string
): Promise<ServerConfig | null> => {
  try {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) return null;
    return serverConfigSchema.safeParse(await response.json()).data ?? null;
  } catch {
    return null;
  }
};

/** Where the server is when one address serves the app and the API. */
export const ownConfigUrl = () => `${window.location.origin}/config`;
