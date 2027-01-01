import ky from 'ky';

import { WorkspaceAccount } from '@colanode/client/services/accounts/workspace-account';
import { AppService } from '@colanode/client/services/app-service';
import { LibraryManifest } from '@colanode/client/services/libraries/library-types';
import { LIBRARY_DOMAIN } from '@colanode/client/types/servers';

/**
 * The account of a workspace that has no server. Every request fails before
 * it leaves the process, so a code path that still asks a server gets an
 * error instead of a connection.
 */
export const createLibraryAccount = (
  app: AppService,
  manifest: LibraryManifest
): WorkspaceAccount => {
  const domain = LIBRARY_DOMAIN;
  return {
    id: manifest.accountId,
    app,
    token: '',
    account: {
      id: manifest.accountId,
      name: manifest.name,
      email: '',
      avatar: null,
      // An empty one means signed out, and the screens would ask to sign in.
      token: 'none',
      deviceId: '',
      server: domain,
      createdAt: manifest.createdAt,
      updatedAt: null,
      syncedAt: null,
    },
    client: ky.create({
      retry: 0,
      fetch: () =>
        Promise.reject(new Error('A library on this device has no server.')),
    }),
    server: {
      domain,
      httpBaseUrl: `https://${domain}`,
      isAvailable: false,
      takesBodies: true,
      keepsDeleted: false,
      confirmNodeStatesAtStartup: () => Promise.resolve(false),
      server: {
        domain,
        name: manifest.name,
        avatar: '',
        attributes: { chatEnabled: false, bodySearch: true },
        version: '',
        createdAt: new Date(manifest.createdAt),
        syncedAt: null,
        state: null,
        isOutdated: false,
        configUrl: '',
      },
    },
    socket: {
      chatEnabled: false,
      isConnected: () => false,
      send: () => false,
      watchWorkspace: () => {},
      wake: () => {},
    },
  };
};
