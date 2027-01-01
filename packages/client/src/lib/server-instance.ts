import type { Account } from '@colanode/client/types/accounts';
import type { ServerAttributes } from '@colanode/client/types/servers';

/** Stands for a server from before servers said which one they are. */
export const unnamedPreviousServer = 'previous';

/** Anything can answer at an address, so this is only used if it is an id. */
export const readInstanceId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[\w-]{16,64}$/.test(value) ? value : undefined;

/**
 * Why a saved account is signed out:
 * - `expired`: only the session ended. It is still the server it was.
 * - `unrecognized`: nobody knows whether the server is still the same one, as
 *   this device last used it before servers said which one they are.
 * - `replaced`: another server answers at the address now.
 */
export type SignedOutReason = 'expired' | 'unrecognized' | 'replaced';

export const getSignedOutReason = (
  account: Pick<Account, 'serverInstance'>,
  server?: Pick<ServerAttributes, 'instanceId'>
): SignedOutReason => {
  if (!server?.instanceId || account.serverInstance === server.instanceId)
    return 'expired';
  return account.serverInstance ? 'replaced' : 'unrecognized';
};
