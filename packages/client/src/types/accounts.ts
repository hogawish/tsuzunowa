export type Account = {
  /** Whether the local service for this saved entry could be opened. */
  localAvailable?: boolean;
  id: string;
  name: string;
  email: string;
  avatar?: string | null;
  token: string;
  deviceId: string;
  server: string;
  createdAt: string;
  updatedAt: string | null;
  syncedAt: string | null;
  /** The server that last let this account in, if that is known. */
  serverInstance?: string | null;
};
