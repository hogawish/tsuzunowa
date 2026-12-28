import { AccountStatus, ApiErrorCode } from '@colanode/core';
import {
  fetchGoogleToken,
  fetchGoogleUser,
} from '@colanode/server/api/client/routes/auth/google-login';
import { database } from '@colanode/server/data/database';
import { verifyPassword } from '@colanode/server/lib/accounts';
import { config } from '@colanode/server/lib/config';
import { isPasswordChangeRateLimited } from '@colanode/server/lib/rate-limits';

const readAccount = (accountId: string) =>
  database
    .selectFrom('accounts')
    .select(['password', 'attributes'])
    .where('id', '=', accountId)
    .where('status', '=', AccountStatus.Active)
    .executeTakeFirst();

/** How somebody who is signed in can prove again who they are. */
export const readReauthenticationMethods = async (accountId: string) => {
  const account = await readAccount(accountId);
  return {
    password: !!account?.password,
    google: config.account.google.enabled && !!account?.attributes?.googleId,
  };
};

/** Null when the person proved who they are, or how to refuse them. */
export const refuseReauthentication = async (
  accountId: string,
  proof: { currentPassword?: string; googleCode?: string }
): Promise<{
  status: 400 | 429;
  code: ApiErrorCode;
  message: string;
} | null> => {
  // Shares its counter with changing the password, which checks the same one.
  if (await isPasswordChangeRateLimited(accountId))
    return {
      status: 429,
      code: ApiErrorCode.TooManyRequests,
      message: 'Too many attempts. Please try again later.',
    };
  const account = await readAccount(accountId);
  if (proof.currentPassword !== undefined && account?.password)
    return (await verifyPassword(proof.currentPassword, account.password))
      ? null
      : {
          status: 400,
          code: ApiErrorCode.CurrentPasswordIncorrect,
          message: 'The current password is incorrect.',
        };
  const googleId = account?.attributes?.googleId;
  if (
    proof.googleCode !== undefined &&
    googleId &&
    config.account.google.enabled
  ) {
    const { clientId, clientSecret } = config.account.google;
    const token = await fetchGoogleToken(
      proof.googleCode,
      clientId,
      clientSecret
    );
    const user = token && (await fetchGoogleUser(token.access_token));
    return user?.id === googleId
      ? null
      : {
          status: 400,
          code: ApiErrorCode.GoogleAuthFailed,
          message: 'Sign in with the Google account you use here.',
        };
  }
  return {
    status: 400,
    code: ApiErrorCode.BadRequest,
    message: 'Confirm that it is you before saving.',
  };
};
