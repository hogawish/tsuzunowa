import { sha256 } from 'js-sha256';

import { redis } from '@colanode/server/data/redis';
import { config } from '@colanode/server/lib/config';

interface RateLimitConfig {
  limit: number;
  window: number;
}

// Counting and setting the expiry are one step, so requests that arrive
// together are all counted and a counter can never be left without an expiry.
const COUNT_SCRIPT = `
local attempts = redis.call('INCR', KEYS[1])
if attempts == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return attempts
`;

const isRateLimited = async (
  key: string,
  { limit, window }: RateLimitConfig
): Promise<boolean> => {
  const redisKey = `rt:${key}`;
  const attempts = await redis.eval(COUNT_SCRIPT, {
    keys: [redisKey],
    arguments: [window.toString()],
  });

  return Number(attempts) > limit;
};

export const isAuthIpRateLimited = async (ip: string): Promise<boolean> => {
  return await isRateLimited(`ai:${ip}`, config.rateLimits.authIp);
};

const FAMILIAR_IP_SECONDS = 90 * 24 * 60 * 60;

const familiarIpKey = (email: string, ip: string) =>
  `lf:${sha256(email)}:${sha256(ip)}`;

/** Remember where an account signs in from, so others cannot lock it out. */
export const rememberLoginIp = async (
  email: string,
  ip: string
): Promise<void> => {
  await redis.set(familiarIpKey(email, ip), '1', {
    expiration: { type: 'EX', value: FAMILIAR_IP_SECONDS },
  });
};

/**
 * An address this account has signed in from has its own counter. Every other
 * address shares one, so spreading attempts over addresses gains nothing and
 * using it up does not stop the account owner.
 */
export const isLoginRateLimited = async (
  email: string,
  ip: string
): Promise<boolean> => {
  const familiar = await redis.exists(familiarIpKey(email, ip));
  const key = familiar
    ? `al:${sha256(email)}:${sha256(ip)}`
    : `al:${sha256(email)}`;
  return await isRateLimited(key, config.rateLimits.authEmail);
};

export const isRegisterRateLimited = async (
  email: string
): Promise<boolean> => {
  return await isRateLimited(
    `ag:${sha256(email)}`,
    config.rateLimits.authEmail
  );
};

export const isPasswordResetRateLimited = async (
  email: string
): Promise<boolean> => {
  return await isRateLimited(
    `ar:${sha256(email)}`,
    config.rateLimits.authEmail
  );
};

const ATTEMPTS_PER_CODE = 4;

/** Count one attempt against a single emailed code. */
export const isCodeRateLimited = async (otpId: string): Promise<boolean> => {
  return await isRateLimited(`oc:${otpId}`, {
    limit: ATTEMPTS_PER_CODE,
    window: config.account.otpTimeout,
  });
};

/** Count one attempt against every code issued for an account. */
export const isAccountCodeRateLimited = async (
  accountId: string
): Promise<boolean> => {
  return await isRateLimited(`oa:${accountId}`, config.rateLimits.authCode);
};

export const clearAccountCodeAttempts = async (
  accountId: string
): Promise<void> => {
  await redis.del(`rt:oa:${accountId}`);
};

export const isPasswordChangeRateLimited = async (
  accountId: string
): Promise<boolean> => {
  return await isRateLimited(`pc:${accountId}`, config.rateLimits.authEmail);
};

export const isDeviceApiRateLimited = async (
  deviceId: string
): Promise<boolean> => {
  return await isRateLimited(`da:${deviceId}`, config.rateLimits.deviceApi);
};

/** Whole seconds until this device may ask again, for a Retry-After header. */
export const getDeviceApiRetryAfter = async (
  deviceId: string
): Promise<number> => {
  const left = await redis.pTTL(`rt:da:${deviceId}`);
  return Math.max(1, Math.ceil(left / 1000));
};

export const isDeviceSocketRateLimited = async (
  deviceId: string
): Promise<boolean> => {
  return await isRateLimited(`ds:${deviceId}`, config.rateLimits.deviceSocket);
};

export const isInviteeSearchRateLimited = async (
  accountId: string
): Promise<boolean> =>
  (await isRateLimited(`is:${accountId}`, config.rateLimits.inviteeSearch)) ||
  (await isRateLimited(
    `isd:${accountId}`,
    config.rateLimits.inviteeSearchDaily
  ));
