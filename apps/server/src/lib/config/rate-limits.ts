import { z } from 'zod/v4';

const DEFAULT_AUTH_IP_LIMIT = 100;
const DEFAULT_AUTH_IP_WINDOW = 600; // in seconds
const DEFAULT_AUTH_EMAIL_LIMIT = 10;
const DEFAULT_AUTH_EMAIL_WINDOW = 600; // in seconds
const DEFAULT_AUTH_CODE_LIMIT = 20;
const DEFAULT_AUTH_CODE_WINDOW = 3600; // in seconds
const DEFAULT_DEVICE_API_LIMIT = 100;
const DEFAULT_DEVICE_API_WINDOW = 60; // in seconds
const DEFAULT_DEVICE_SOCKET_LIMIT = 20;
const DEFAULT_DEVICE_SOCKET_WINDOW = 60; // in seconds

const DEFAULT_INVITEE_SEARCH_LIMIT = 60;
const DEFAULT_INVITEE_SEARCH_WINDOW = 60; // in seconds
const DEFAULT_INVITEE_SEARCH_DAILY_LIMIT = 600;
const DEFAULT_INVITEE_SEARCH_DAILY_WINDOW = 86400; // in seconds

const rateLimitSchema = (limit: number, window: number) =>
  z
    .object({
      limit: z.coerce.number().int().positive().default(limit),
      window: z.coerce.number().int().positive().default(window),
    })
    .prefault({});

export const rateLimitsConfigSchema = z
  .object({
    authIp: rateLimitSchema(DEFAULT_AUTH_IP_LIMIT, DEFAULT_AUTH_IP_WINDOW),
    authEmail: rateLimitSchema(
      DEFAULT_AUTH_EMAIL_LIMIT,
      DEFAULT_AUTH_EMAIL_WINDOW
    ),
    authCode: rateLimitSchema(
      DEFAULT_AUTH_CODE_LIMIT,
      DEFAULT_AUTH_CODE_WINDOW
    ),
    deviceApi: rateLimitSchema(
      DEFAULT_DEVICE_API_LIMIT,
      DEFAULT_DEVICE_API_WINDOW
    ),
    deviceSocket: rateLimitSchema(
      DEFAULT_DEVICE_SOCKET_LIMIT,
      DEFAULT_DEVICE_SOCKET_WINDOW
    ),
    // Per account, for finding people by a part of their name or email.
    inviteeSearch: rateLimitSchema(
      DEFAULT_INVITEE_SEARCH_LIMIT,
      DEFAULT_INVITEE_SEARCH_WINDOW
    ),
    inviteeSearchDaily: rateLimitSchema(
      DEFAULT_INVITEE_SEARCH_DAILY_LIMIT,
      DEFAULT_INVITEE_SEARCH_DAILY_WINDOW
    ),
  })
  .prefault({});

export type RateLimitsConfig = z.infer<typeof rateLimitsConfigSchema>;
