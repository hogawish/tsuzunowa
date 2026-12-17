import { sha256 } from 'js-sha256';

import { redis } from '@colanode/server/data/redis';
import { config } from '@colanode/server/lib/config';

interface RateLimitConfig {
  limit: number;
  window: number;
}

const isRateLimited = async (
  key: string,
  { limit, window }: RateLimitConfig
): Promise<boolean> => {
  const redisKey = `rt:${key}`;
  const attempts = await redis.incr(redisKey);

  // Set expiry on first attempt
  if (attempts === 1) {
    await redis.expire(redisKey, window);
  }

  return attempts > limit;
};

export const isAuthIpRateLimited = async (ip: string): Promise<boolean> => {
  return await isRateLimited(`ai:${ip}`, config.rateLimits.authIp);
};

export const isAuthEmailRateLimited = async (
  email: string
): Promise<boolean> => {
  const emailHash = sha256(email);
  return await isRateLimited(`ae:${emailHash}`, config.rateLimits.authEmail);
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

export const isDeviceSocketRateLimited = async (
  deviceId: string
): Promise<boolean> => {
  return await isRateLimited(`ds:${deviceId}`, config.rateLimits.deviceSocket);
};
