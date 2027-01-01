import {
  ServerAppearance,
  ServerBrowserStorage,
  ServerDesktopApp,
  ServerIntegrationsConfig,
  ServerNotice,
  ServerSignInProvider,
} from '@colanode/core';

export type ServerAccountAttributes = {
  google: {
    enabled: boolean;
    clientId: string;
  };
};

export type ServerAttributes = {
  /** Which server answers at this address. Older ones do not say. */
  instanceId?: string;
  appearance?: ServerAppearance;
  browserStorage?: ServerBrowserStorage;
  notice?: ServerNotice;
  pathPrefix?: string | null;
  insecure?: boolean;
  account?: ServerAccountAttributes;
  signInProvider?: ServerSignInProvider;
  sha?: string | null;
  integrations?: ServerIntegrationsConfig;
  /** Only from a server that hands out the desktop app. */
  desktopApp?: ServerDesktopApp;
  /** Nobody can sign in until the first operator has registered. */
  awaitingSetup?: boolean;
  bodySearch?: boolean;
  workspaceBrowse?: boolean;
  scopedDocumentSync?: boolean;
  chatEnabled?: boolean;
  /** The server can hand back a node's merged state on request. */
  nodeStates?: boolean;
  /** A first sync can leave out files, and hand them over on request. */
  filesOnOpen?: boolean;
  archives?: boolean;
  trashDays?: number;
  /** Which form of bodies the server can work with. See `BODY_FORM`. */
  bodyForm?: number;
  /** What a device holds can be compared with what the server has. */
  nodeCheck?: boolean;
};

export type ServerState = {
  isAvailable: boolean;
  lastCheckedAt: Date;
  lastCheckedSuccessfullyAt: Date | null;
  count: number;
  /** The server is not used from here. `address` is what it sees. */
  refused?: { address: string | null } | null;
};

export type Server = {
  domain: string;
  name: string;
  avatar: string;
  attributes: ServerAttributes;
  version: string;
  createdAt: Date;
  syncedAt: Date | null;
  state: ServerState | null;
  isOutdated: boolean;
  configUrl: string;
};

/** Stands where the domain of a server goes in a library, which has none. */
export const LIBRARY_DOMAIN = 'library.invalid';
