import { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import ky from 'ky';

import {
  AccountStatus,
  generateId,
  IdType,
  ApiErrorCode,
  apiErrorOutputSchema,
  loginOutputSchema,
  googleLoginInputSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { UpdateAccount } from '@colanode/server/data/schema';
import {
  accountSuspendedError,
  buildLoginSuccessOutput,
  buildLoginVerifyOutput,
  isPasswordConfirmed,
  providerRequiredError,
  publishDevicesSignedOut,
} from '@colanode/server/lib/accounts';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { saveAvatar } from '@colanode/server/lib/avatars';
import { config } from '@colanode/server/lib/config';
import {
  holdActiveProvider,
  isAddressRequired,
  requiresProvider,
} from '@colanode/server/lib/sign-in-provider/settings';
import { AccountAttributes } from '@colanode/server/types/accounts';

const GoogleUserInfoUrl = 'https://www.googleapis.com/oauth2/v1/userinfo';
const GoogleTokenUrl = 'https://oauth2.googleapis.com/token';

// While implementing this I was getting significant latencies from Google responses
// and I thought that was normal, therefore I set the timeout to 10 seconds.
// Later that day, I realized that Google was experiencing a large outage (https://status.cloud.google.com/incidents/ow5i3PPK96RduMcb1SsW)
// and now I decided to keep it at 10 seconds as a memory.
const GoogleRequestTimeout = 1000 * 10;

interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  scope: string;
  token_type: string;
  id_token?: string;
  refresh_token?: string;
}

interface GoogleUserResponse {
  id: string;
  email: string;
  name: string;
  verified_email: boolean;
  picture?: string | null;
}

export const fetchGoogleToken = async (
  code: string,
  clientId: string,
  clientSecret: string
): Promise<GoogleTokenResponse | null> => {
  try {
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: 'postmessage',
      grant_type: 'authorization_code',
    });

    const token = await ky
      .post(GoogleTokenUrl, {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params,
        timeout: GoogleRequestTimeout,
      })
      .json<GoogleTokenResponse>();

    return token;
  } catch {
    return null;
  }
};

export const fetchGoogleUser = async (
  accessToken: string
): Promise<GoogleUserResponse | null> => {
  try {
    const user = await ky
      .get(GoogleUserInfoUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        timeout: GoogleRequestTimeout,
      })
      .json<GoogleUserResponse>();

    return user;
  } catch {
    return null;
  }
};

const uploadGooglePictureAsAvatar = async (
  pictureUrl: string
): Promise<string | null> => {
  try {
    const arrayBuffer = await ky
      .get(pictureUrl, { timeout: GoogleRequestTimeout })
      .arrayBuffer();

    return await saveAvatar(Buffer.from(arrayBuffer));
  } catch {
    return null;
  }
};

export const googleLoginRoute: FastifyPluginCallbackZod = (
  instance,
  _,
  done
) => {
  instance.route({
    method: 'POST',
    url: '/google/login',
    schema: {
      body: googleLoginInputSchema,
      response: {
        200: loginOutputSchema,
        400: apiErrorOutputSchema,
        429: apiErrorOutputSchema,
      },
    },
    handler: async (request, reply) => {
      if (!config.account.google.enabled) {
        return reply.code(400).send({
          code: ApiErrorCode.GoogleAuthFailed,
          message: 'Google login is not allowed.',
        });
      }

      const input = request.body;

      const token = await fetchGoogleToken(
        input.code,
        config.account.google.clientId,
        config.account.google.clientSecret
      );

      if (!token?.access_token) {
        return reply.code(400).send({
          code: ApiErrorCode.GoogleAuthFailed,
          message: 'Google access token not found.',
        });
      }

      const googleUser = await fetchGoogleUser(token.access_token);
      if (!googleUser) {
        return reply.code(400).send({
          code: ApiErrorCode.GoogleAuthFailed,
          message: 'Failed to authenticate with Google.',
        });
      }

      const result = await database.transaction().execute(async (tx) => {
        const mode = await readAccountVerificationMode(tx);
        const manual = mode === 'manual';
        if (manual && !googleUser.verified_email)
          return { error: 'unverified' } as const;
        const email = manual
          ? googleUser.email.toLowerCase()
          : googleUser.email;
        let existingAccount = await tx
          .selectFrom('accounts')
          .where('email', '=', email)
          .selectAll()
          .forUpdate()
          .executeTakeFirst();

        // Before the account is touched: nothing may change this way.
        const provider = await holdActiveProvider(tx);
        if (
          existingAccount
            ? await requiresProvider(existingAccount, provider, tx)
            : isAddressRequired(provider, email)
        )
          return { error: 'elsewhere' } as const;

        if (existingAccount) {
          const existingGoogleId = existingAccount.attributes?.googleId;
          if (existingGoogleId && existingGoogleId !== googleUser.id)
            return { error: 'duplicate' } as const;
          if (existingAccount.status === AccountStatus.Suspended)
            return { error: 'suspended' } as const;
          const updateAccount: UpdateAccount = {};
          let removedDevices: { id: string }[] = [];
          if (existingGoogleId !== googleUser.id) {
            if (!googleUser.verified_email)
              return { error: 'unverified' } as const;
            const newAttributes: AccountAttributes = {
              ...existingAccount.attributes,
              googleId: googleUser.id,
            };
            updateAccount.attributes = JSON.stringify(newAttributes);
          }
          // Google proves who owns the address. A password nobody has confirmed
          // may be somebody else's, so it and its sessions do not stay.
          if (
            existingAccount.password &&
            !(await isPasswordConfirmed(tx, existingAccount))
          ) {
            updateAccount.password = null;
            removedDevices = await tx
              .deleteFrom('devices')
              .where('account_id', '=', existingAccount.id)
              .returning('id')
              .execute();
          }
          if (
            !manual &&
            existingAccount.status !== AccountStatus.Active &&
            googleUser.verified_email
          ) {
            updateAccount.status = AccountStatus.Active;
          }
          if (manual && existingAccount.status === AccountStatus.Pending) {
            updateAccount.status = AccountStatus.Unverified;
            updateAccount.name = googleUser.name;
          }
          if (Object.keys(updateAccount).length > 0) {
            updateAccount.updated_at = new Date();
            existingAccount = await tx
              .updateTable('accounts')
              .returningAll()
              .set(updateAccount)
              .where('id', '=', existingAccount.id)
              .executeTakeFirstOrThrow();
          }
          return {
            account: existingAccount,
            mode,
            created: false,
            removedDevices,
          } as const;
        }
        const status =
          (!manual && googleUser.verified_email) || mode === 'automatic'
            ? AccountStatus.Active
            : AccountStatus.Unverified;
        const account = await tx
          .insertInto('accounts')
          .values({
            id: generateId(IdType.Account),
            name: googleUser.name,
            email,
            avatar: null,
            status,
            created_at: new Date(),
            password: null,
            attributes: JSON.stringify({ googleId: googleUser.id }),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return { account, mode, created: true, removedDevices: [] } as const;
      });
      if ('error' in result && result.error === 'suspended')
        return reply.code(400).send(accountSuspendedError);
      if ('error' in result && result.error === 'elsewhere')
        return reply.code(400).send(providerRequiredError);
      if ('error' in result)
        return reply.code(400).send({
          code: ApiErrorCode.GoogleAuthFailed,
          message:
            result.error === 'unverified'
              ? 'A verified Google email is required.'
              : 'Google account already exists.',
        });
      publishDevicesSignedOut(result.account.id, result.removedDevices);
      let newAccount = result.account;
      if (!newAccount.avatar && googleUser.picture) {
        const avatar = await uploadGooglePictureAsAvatar(googleUser.picture);
        if (avatar) {
          const updated = await database
            .updateTable('accounts')
            .set({ avatar, updated_at: new Date() })
            .where('id', '=', newAccount.id)
            .where('avatar', 'is', null)
            .returningAll()
            .executeTakeFirst();
          if (updated) newAccount = updated;
        }
      }

      if (
        (result.created || result.mode === 'manual') &&
        newAccount.status !== AccountStatus.Active
      ) {
        if (result.mode === 'email') {
          const output = await buildLoginVerifyOutput(newAccount);
          return output;
        }

        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message:
            'Account is not verified yet. Contact your administrator to verify your account.',
        });
      }

      const output = await buildLoginSuccessOutput(newAccount, request.client, {
        method: 'google',
      });
      if (!output)
        return reply.code(400).send({
          code: ApiErrorCode.AccountPendingVerification,
          message:
            'Account is not verified yet. Contact your administrator to verify your account.',
        });
      return output;
    },
  });

  done();
};
