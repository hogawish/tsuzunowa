import {
  AccountStatus,
  type AccountProof,
  type AccountVerification,
  ApiErrorCode,
  type ConfirmedAction,
} from '@colanode/core';
import {
  fetchGoogleToken,
  fetchGoogleUser,
} from '@colanode/server/api/client/routes/auth/google-login';
import { database } from '@colanode/server/data/database';
import { verifyPassword } from '@colanode/server/lib/accounts';
import { config } from '@colanode/server/lib/config';
import { isPasswordChangeRateLimited } from '@colanode/server/lib/rate-limits';
import { takeOnce, keepFor } from '@colanode/server/lib/sign-in-provider/flow';
import {
  createSecret,
  hashSecret,
} from '@colanode/server/lib/sign-in-provider/secret';
import {
  readActiveProvider,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';
import type { AccountContext } from '@colanode/server/types/api';

const CONFIRMATION_SECONDS = 5 * 60;
const SERVER_LINK_MS = 15 * 60 * 1000;

const readAccount = (accountId: string) =>
  database
    .selectFrom('accounts')
    .select(['id', 'email', 'password', 'attributes'])
    .where('id', '=', accountId)
    .where('status', '=', AccountStatus.Active)
    .executeTakeFirst();

/** The way in when nothing else works has nothing else to confirm with. */
const cameByServerLink = async ({ id, deviceId }: AccountContext) => {
  const device = await database
    .selectFrom('devices')
    .select(['sign_in_method', 'created_at'])
    .where('id', '=', deviceId)
    .where('account_id', '=', id)
    .executeTakeFirst();
  return (
    device?.sign_in_method === 'server-link' &&
    Date.now() - device.created_at.getTime() < SERVER_LINK_MS
  );
};

const isLinked = async (accountId: string, issuer: string) =>
  !!(await database
    .selectFrom('account_identities')
    .select('account_id')
    .where('account_id', '=', accountId)
    .where('issuer', '=', issuer)
    .executeTakeFirst());

/** How somebody who is signed in can prove again who they are. */
export const readReauthenticationMethods = async (
  context: AccountContext
): Promise<AccountVerification> => {
  const account = await readAccount(context.id);
  const password = !!account?.password;
  const google =
    config.account.google.enabled && !!account?.attributes?.googleId;
  const provider = await readActiveProvider();
  if (!account || !provider) return { password, google };
  const required = await requiresProvider(account, provider);
  return {
    password: password && !required,
    google: google && !required,
    provider: (await isLinked(account.id, provider.settings.issuer))
      ? provider.settings.name
      : null,
    serverLink: await cameByServerLink(context),
  };
};

export type Refusal = {
  status: 400 | 429;
  code: ApiErrorCode;
  message: string;
};

/** Null when the password or the Google account is theirs. */
export const refusePasswordOrGoogle = async (
  accountId: string,
  proof: Pick<AccountProof, 'currentPassword' | 'googleCode'>
): Promise<Refusal | null> => {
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

type Confirmation = {
  accountId: string;
  deviceId: string;
  action: ConfirmedAction;
  connectionId: string;
};

const confirmationKey = (secret: string) =>
  `sign-in-provider:confirmation:${hashSecret(secret)}`;

/** After the provider has asked this person again who they are. */
export const createConfirmation = async (
  { id, deviceId }: AccountContext,
  action: ConfirmedAction,
  connectionId: string
) => {
  const secret = createSecret();
  const confirmation: Confirmation = {
    accountId: id,
    deviceId,
    action,
    connectionId,
  };
  await keepFor(confirmationKey(secret), confirmation, CONFIRMATION_SECONDS);
  return secret;
};

/** Null when the person proved who they are, or how to refuse them. */
export const refuseReauthentication = async (
  context: AccountContext,
  proof: AccountProof,
  action: ConfirmedAction
): Promise<Refusal | null> => {
  const provider = await readActiveProvider();
  if (!provider) return refusePasswordOrGoogle(context.id, proof);
  if (proof.providerConfirmation !== undefined) {
    const found = await takeOnce<Confirmation>(
      confirmationKey(proof.providerConfirmation)
    );
    return found?.accountId === context.id &&
      found.deviceId === context.deviceId &&
      found.action === action &&
      found.connectionId === provider.connectionId
      ? null
      : {
          status: 400,
          code: ApiErrorCode.ProviderSignInFailed,
          message: 'The confirmation has expired. Confirm again.',
        };
  }
  if (await cameByServerLink(context)) return null;
  const account = await readAccount(context.id);
  if (!account || (await requiresProvider(account, provider)))
    return {
      status: 400,
      code: ApiErrorCode.ProviderRequired,
      message: `Confirm with ${provider.settings.name} that it is you.`,
    };
  return refusePasswordOrGoogle(context.id, proof);
};
