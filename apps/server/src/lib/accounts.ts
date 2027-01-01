import argon2 from '@node-rs/argon2';
import type { Transaction } from 'kysely';
import ms from 'ms';

import {
  ApiErrorCode,
  canSeeEmailAddresses,
  hideEmailAddresses,
  IdType,
  AccountStatus,
  UserStatus,
  WorkspaceRole,
  WorkspaceOutput,
  LoginSuccessOutput,
  generateId,
  LoginVerifyOutput,
  trimString,
  WorkspaceStatus,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type {
  DatabaseSchema,
  SelectAccount,
} from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import { readAccountVerificationMode } from '@colanode/server/lib/account-verification';
import { eventBus } from '@colanode/server/lib/event-bus';
import {
  deleteOtp,
  fetchOtp,
  generateOtpCode,
  saveOtp,
} from '@colanode/server/lib/otps';
import {
  clearAccountCodeAttempts,
  isAccountCodeRateLimited,
  isCodeRateLimited,
} from '@colanode/server/lib/rate-limits';
import {
  acceptsSession,
  holdActiveProvider,
  readActiveProvider,
  type StoredSession,
} from '@colanode/server/lib/sign-in-provider/settings';
import { generateToken } from '@colanode/server/lib/tokens';
import { createDefaultWorkspace } from '@colanode/server/lib/workspaces';
import { emailService } from '@colanode/server/services/email-service';
import { jobService } from '@colanode/server/services/job-service';
import {
  emailPasswordResetTemplate,
  emailVerifyTemplate,
  workspaceInvitationTemplate,
} from '@colanode/server/templates';
import { AccountAttributes } from '@colanode/server/types/accounts';
import { ClientContext } from '@colanode/server/types/api';
import { DeviceType } from '@colanode/server/types/devices';
import {
  Otp,
  AccountRegistration,
  AccountVerifyOtpAttributes,
  AccountPasswordResetOtpAttributes,
} from '@colanode/server/types/otps';

/** Says nothing about whether an account exists. */
export const providerRequiredError = {
  code: ApiErrorCode.ProviderRequired,
  message: 'Sign in through your organization.',
};

/** How the person proved who they are. Every caller has to say it. */
export type SignIn =
  | { method: 'password' | 'setup-link'; expectedPassword?: string }
  | { method: 'google' | 'email-code' }
  | { method: 'provider'; connectionId: string }
  | { method: 'server-link'; expiresAt: Date };

/** Only for someone who has already proven that the account is theirs. */
export const accountSuspendedError = {
  code: ApiErrorCode.AccountSuspended,
  message: 'This account is suspended. Contact your administrator.',
};

export const generatePasswordHash = async (
  password: string
): Promise<string> => {
  return await argon2.hash(password, {
    memoryCost: 19456,
    timeCost: 2,
    parallelism: 1,
  });
};

export const verifyPassword = async (
  password: string,
  hash: string
): Promise<boolean> => {
  return await argon2.verify(hash, password);
};

// Workspace memberships store a copy of the account name. Keep any
// workspace-specific custom_name, role, and membership status intact.
export const syncAccountMemberNames = (
  tx: Transaction<DatabaseSchema>,
  account: SelectAccount
) =>
  tx
    .updateTable('users')
    .set({ name: account.name, updated_at: new Date(), updated_by: account.id })
    .where('account_id', '=', account.id)
    .where('name', '!=', account.name)
    .returning(['id', 'workspace_id'])
    .execute();

export function publishMemberNameUpdates(
  accountId: string,
  users: { id: string; workspace_id: string }[]
) {
  for (const user of users) {
    eventBus.publish({
      type: 'user.updated',
      userId: user.id,
      accountId,
      workspaceId: user.workspace_id,
    });
  }
}

const describeSession = (signIn: SignIn): StoredSession => ({
  sign_in_method: signIn.method,
  provider_connection_id:
    signIn.method === 'provider' ? signIn.connectionId : null,
  provider_confirmed_at: signIn.method === 'provider' ? new Date() : null,
  expires_at: signIn.method === 'server-link' ? signIn.expiresAt : null,
});

export async function buildLoginSuccessOutput(
  account: SelectAccount,
  client: ClientContext,
  signIn: SignIn
): Promise<LoginSuccessOutput | null> {
  if (account.status === AccountStatus.Suspended) return null;
  const session = describeSession(signIn);
  // Before anything is created for a person who may not come in this way. The
  // transaction below asks again.
  if (!(await acceptsSession(account, session, await readActiveProvider())))
    return null;
  const expectedPassword =
    'expectedPassword' in signIn ? signIn.expectedPassword : undefined;
  const manual = (await readAccountVerificationMode()) === 'manual';
  if (manual && account.status !== AccountStatus.Active) return null;
  const users = await database
    .selectFrom('users')
    .where('account_id', '=', account.id)
    .where('status', '=', UserStatus.Active)
    .where('role', '!=', 'none')
    .selectAll()
    .execute();

  // Repair older invited memberships on a successful login, including
  // invitations whose registration needed separate account verification.
  if (
    account.status === AccountStatus.Active &&
    users.some((user) => user.name !== account.name)
  ) {
    const updatedUsers = await database.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom('accounts')
        .selectAll()
        .where('id', '=', account.id)
        .where('status', '=', AccountStatus.Active)
        .forUpdate()
        .executeTakeFirst();
      return current ? syncAccountMemberNames(tx, current) : [];
    });
    publishMemberNameUpdates(account.id, updatedUsers);
  }

  const workspaceOutputs: WorkspaceOutput[] = [];
  if (users.length > 0) {
    const workspaceIds = users.map((u) => u.workspace_id);
    const workspaces = await database
      .selectFrom('workspaces')
      .where('id', 'in', workspaceIds)
      .where('status', '!=', WorkspaceStatus.Moving)
      .selectAll()
      .execute();

    for (const user of users) {
      const workspace = workspaces.find((w) => w.id === user.workspace_id);

      if (!workspace) {
        continue;
      }

      workspaceOutputs.push({
        id: workspace.id,
        kind: workspace.kind ?? undefined,
        name: workspace.name,
        avatar: workspace.avatar,
        description: workspace.description,
        status: workspace.status,
        user: {
          id: user.id,
          accountId: user.account_id,
          role: user.role as WorkspaceRole,
        },
      });
    }
  }

  if (workspaceOutputs.length === 0) {
    const workspace = await createDefaultWorkspace(account);
    if (workspace) workspaceOutputs.push(workspace);
  }

  const deviceId = generateId(IdType.Device);
  const { token, salt, hash } = generateToken(deviceId);

  const insertDevice = (db: typeof database) =>
    db
      .insertInto('devices')
      .values({
        id: deviceId,
        account_id: account.id,
        token_hash: hash,
        token_salt: salt,
        token_generated_at: new Date(),
        type: client.type === 'desktop' ? DeviceType.Desktop : DeviceType.Web,
        ip: client.ip,
        platform: trimString(client.platform, 255),
        version: client.version,
        created_at: new Date(),
        ...session,
      })
      .returning('id')
      .executeTakeFirst();

  // Device issuance must serialize with suspension and, when a password was
  // verified, with password changes.
  const device = await database.transaction().execute(async (trx) => {
    // Held until the session exists, so that nobody can come in another way
    // while an operator is making the provider a requirement.
    const provider = await holdActiveProvider(trx);
    if (!(await acceptsSession(account, session, provider, trx))) return null;
    const currentManual = (await readAccountVerificationMode(trx)) === 'manual';
    const checkStatus = expectedPassword !== undefined || currentManual;
    const match = await trx
      .selectFrom('accounts')
      .select('id')
      .where('id', '=', account.id)
      .where('status', '!=', AccountStatus.Suspended)
      .$if(checkStatus, (q) =>
        q.where(
          'status',
          '=',
          currentManual ? AccountStatus.Active : account.status
        )
      )
      .$if(expectedPassword !== undefined, (q) =>
        q.where('password', '=', expectedPassword!)
      )
      .forShare()
      .executeTakeFirst();
    return match ? await insertDevice(trx) : null;
  });

  if (device === null) return null;

  if (!device) {
    throw new Error('Failed to create device.');
  }

  return {
    type: 'success',
    account: {
      id: account.id,
      name: account.name,
      email: account.email,
      avatar: account.avatar,
    },
    workspaces: workspaceOutputs,
    deviceId: device.id,
    token,
  };
}

/** Account attributes recording that its address has been confirmed. */
export const withVerifiedEmail = (account: SelectAccount): string => {
  const attributes: AccountAttributes = {
    ...account.attributes,
    emailVerified: true,
  };
  return JSON.stringify(attributes);
};

/**
 * Whether the account's password belongs to its owner: they entered an emailed
 * code, or a server operator approved the registration.
 */
export const isPasswordConfirmed = async (
  tx: Transaction<DatabaseSchema>,
  account: SelectAccount
): Promise<boolean> => {
  if (account.attributes?.emailVerified) return true;
  const approval = await tx
    .selectFrom('account_approval_audit')
    .select('sequence')
    .where('target_account_id', '=', account.id)
    .limit(1)
    .executeTakeFirst();
  return approval !== undefined;
};

/** Close the connections of devices removed with a credential change. */
export const publishDevicesSignedOut = (
  accountId: string,
  devices: readonly { id: string }[]
) => {
  for (const device of devices) {
    eventBus.publish({
      type: 'device.deleted',
      accountId,
      deviceId: device.id,
      reason: 'password-change',
    });
  }
};

export const buildLoginVerifyOutput = async (
  account: SelectAccount,
  registration?: AccountRegistration
): Promise<LoginVerifyOutput> => {
  const id = generateId(IdType.OtpCode);
  const expiresAt = new Date(
    Date.now() + ms(`${config.account.otpTimeout} seconds`)
  ).toISOString();
  const output: LoginVerifyOutput = { type: 'verify', id, expiresAt };

  // A code exists only when it can be delivered to the account's address.
  if (!config.email.enabled) return output;

  const otp: Otp<AccountVerifyOtpAttributes> = {
    id,
    expiresAt,
    otp: generateOtpCode(),
    attributes: {
      accountId: account.id,
      registration,
    },
  };

  await saveOtp(id, otp);
  await jobService.addJob({
    type: 'email.verify.send',
    otpId: id,
  });

  return output;
};

export const verifyOtpCode = async (
  id: string,
  otpCode: string
): Promise<AccountVerifyOtpAttributes | null> => {
  const otp = await fetchOtp<AccountVerifyOtpAttributes>(id);
  if (!otp) {
    return null;
  }

  // Every attempt is counted before the code is compared, so attempts sent
  // together cannot share one count.
  const { accountId } = otp.attributes;
  if (await isCodeRateLimited(id)) {
    await deleteOtp(id);
    return null;
  }
  if (await isAccountCodeRateLimited(accountId)) return null;
  if (otp.otp !== otpCode) return null;

  // Only the request that removes the code may use it.
  if (!(await deleteOtp(id))) return null;
  await clearAccountCodeAttempts(accountId);
  return otp.attributes;
};

export const sendEmailVerifyEmail = async (otpId: string): Promise<void> => {
  const otp = await fetchOtp<AccountVerifyOtpAttributes>(otpId);
  if (!otp) {
    return;
  }

  const account = await database
    .selectFrom('accounts')
    .where('id', '=', otp.attributes.accountId)
    .selectAll()
    .executeTakeFirst();

  if (!account) {
    return;
  }

  const email = account.email;
  const name = account.name;
  const otpCode = otp.otp;

  const html = emailVerifyTemplate({
    name,
    otp: otpCode,
  });

  await emailService.sendEmail({
    subject: 'Your Tsuzunowa email verification code',
    to: email,
    html,
  });
};

export const sendEmailPasswordResetEmail = async (
  otpId: string
): Promise<void> => {
  const otp = await fetchOtp<AccountPasswordResetOtpAttributes>(otpId);
  if (!otp) {
    return;
  }

  const account = await database
    .selectFrom('accounts')
    .where('id', '=', otp.attributes.accountId)
    .selectAll()
    .executeTakeFirst();

  if (!account) {
    return;
  }

  const email = account.email;
  const name = account.name;
  const otpCode = otp.otp;

  const html = emailPasswordResetTemplate({
    name,
    otp: otpCode,
  });

  await emailService.sendEmail({
    subject: 'Your Tsuzunowa password reset code',
    to: email,
    html,
  });
};

export const sendWorkspaceInvitationEmail = async (
  userId: string
): Promise<void> => {
  if (!config.email.enabled || !config.web) {
    return;
  }

  // The email may have been queued before the person was suspended.
  const user = await database
    .selectFrom('users')
    .innerJoin('accounts', 'accounts.id', 'users.account_id')
    .where('users.id', '=', userId)
    .where('accounts.status', '!=', AccountStatus.Suspended)
    .selectAll('users')
    .executeTakeFirst();

  if (!user) {
    return;
  }

  const workspace = await database
    .selectFrom('workspaces')
    .where('id', '=', user.workspace_id)
    .selectAll()
    .executeTakeFirst();

  if (!workspace) {
    return;
  }

  const inviterAccount = await database
    .selectFrom('accounts')
    .where('id', '=', user.created_by)
    .selectAll()
    .executeTakeFirst();

  if (!inviterAccount) {
    return;
  }

  const inviterName = canSeeEmailAddresses(user.role as WorkspaceRole)
    ? inviterAccount.name
    : hideEmailAddresses(inviterAccount.name);

  const html = workspaceInvitationTemplate({
    inviteeName: user.name,
    inviterName,
    workspaceName: workspace.name,
    invitationUrl: `${config.web.protocol}://${config.web.domain}`,
  });

  await emailService.sendEmail({
    subject: `${inviterName} invited you to ${workspace.name} on Tsuzunowa`,
    to: user.email,
    html,
  });
};
