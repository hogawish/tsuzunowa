import { sha256 } from 'js-sha256';

import { AccountStatus } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { acceptsSession } from '@colanode/server/lib/sign-in-provider/settings';
import { uuid } from '@colanode/server/lib/utils';
import { AccountContext } from '@colanode/server/types/api';

const DEVICE_TOKEN_PREFIX = 'cnd_';

interface GenerateTokenResult {
  token: string;
  salt: string;
  hash: string;
}

interface TokenData {
  deviceId: string;
  secret: string;
}

type VerifyTokenResult =
  | {
      authenticated: false;
      /** The person has to sign in again. */
      deviceMissing?: boolean;
    }
  | {
      authenticated: true;
      account: AccountContext;
    };

export const generateToken = (deviceId: string): GenerateTokenResult => {
  const salt = uuid();
  const secret = uuid() + uuid();
  const hash = sha256(secret + salt);
  const token = DEVICE_TOKEN_PREFIX + deviceId + secret;

  return {
    token,
    salt,
    hash,
  };
};

export const parseToken = (token: string): TokenData | null => {
  if (!token.startsWith(DEVICE_TOKEN_PREFIX)) {
    return null;
  }

  const tokenWithoutPrefix = token.slice(DEVICE_TOKEN_PREFIX.length);
  const deviceId = tokenWithoutPrefix.slice(0, 28);
  const secret = tokenWithoutPrefix.slice(28);
  return {
    deviceId,
    secret,
  };
};

export const verifyToken = async (
  tokenData: TokenData
): Promise<VerifyTokenResult> => {
  const manual = (await readAccountVerificationMode()) === 'manual';
  const device = await database
    .selectFrom('devices')
    .innerJoin('accounts as owner', 'owner.id', 'devices.account_id')
    .leftJoin('sign_in_provider as provider', (join) =>
      join.on('provider.id', '=', 1)
    )
    .selectAll('devices')
    .select(['owner.email', 'provider.active', 'provider.connection_id'])
    .where('devices.id', '=', tokenData.deviceId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('accounts')
          .select('id')
          .whereRef('accounts.id', '=', 'devices.account_id')
          .where('status', '!=', AccountStatus.Suspended)
          .$if(manual, (q) => q.where('status', '=', AccountStatus.Active))
      )
    )
    .executeTakeFirst();

  if (!device) {
    return { authenticated: false, deviceMissing: true };
  }

  if (!verifySecret(tokenData.secret, device.token_salt, device.token_hash)) {
    return {
      authenticated: false,
    };
  }

  // The session stays stored, and works again if the rule is lifted.
  if (
    !(await acceptsSession(
      { id: device.account_id, email: device.email },
      device,
      device.active && device.connection_id
        ? { settings: device.active, connectionId: device.connection_id }
        : null
    ))
  )
    return { authenticated: false, deviceMissing: true };

  return {
    authenticated: true,
    account: {
      id: device.account_id,
      deviceId: device.id,
    },
  };
};

const verifySecret = (secret: string, salt: string, hash: string): boolean => {
  const computedHash = sha256(secret + salt);
  return computedHash === hash;
};
