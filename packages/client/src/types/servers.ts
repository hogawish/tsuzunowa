import { ServerAppearance, ServerIntegrationsConfig } from '@colanode/core';

export type ServerAccountAttributes = {
  google: {
    enabled: boolean;
    clientId: string;
  };
};

export type ServerAttributes = {
  appearance?: ServerAppearance;
  pathPrefix?: string | null;
  insecure?: boolean;
  account?: ServerAccountAttributes;
  sha?: string | null;
  integrations?: ServerIntegrationsConfig;
  bodySearch?: boolean;
  workspaceBrowse?: boolean;
  scopedDocumentSync?: boolean;
  chatEnabled?: boolean;
  /** The server can hand back a node's merged state on request. */
  nodeStates?: boolean;
};

export type ServerState = {
  isAvailable: boolean;
  lastCheckedAt: Date;
  lastCheckedSuccessfullyAt: Date | null;
  count: number;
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
