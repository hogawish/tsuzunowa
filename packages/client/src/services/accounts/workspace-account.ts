import type { AccountService } from '@colanode/client/services/accounts/account-service';
import type { AccountSocket } from '@colanode/client/services/accounts/account-socket';
import type { ServerService } from '@colanode/client/services/server-service';

/**
 * What a workspace needs of the account it belongs to. A signed-in account
 * is one, and so is the stand-in that a workspace without a server uses.
 */
export type WorkspaceAccount = Pick<
  AccountService,
  'id' | 'account' | 'app' | 'client' | 'token'
> & {
  readonly server: Pick<
    ServerService,
    | 'confirmNodeStatesAtStartup'
    | 'domain'
    | 'httpBaseUrl'
    | 'isAvailable'
    | 'server'
    | 'takesBodies'
    | 'keepsDeleted'
  >;
  readonly socket: Pick<
    AccountSocket,
    'chatEnabled' | 'isConnected' | 'send' | 'watchWorkspace' | 'wake'
  >;
};
