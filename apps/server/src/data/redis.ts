import { createClient } from '@redis/client';

import { config } from '@colanode/server/lib/config';
import { createLogger } from '@colanode/server/lib/logger';

const logger = createLogger('server:redis');

/** How often the first connection is tried, for about fifteen seconds. */
const FIRST_ATTEMPTS = 10;
const LONGEST_WAIT_MS = 2_000;
const PING_MS = 10_000;
const SILENCE_MS = 30_000;

/**
 * A connection can be lost at any time, such as when Redis restarts. An error
 * that nobody listens for would then stop the whole server, so every client
 * comes from here, with a listener from the start.
 *
 * Once there was a connection, a new one is tried for as long as it takes. A
 * connection that has gone silent counts as lost: it can end without a word.
 */
export const createRedisClient = (purpose: string) => {
  let connected = false;
  let lost = false;
  const client = createClient({
    url: config.redis.url,
    database: config.redis.db,
    pingInterval: PING_MS,
    socket: {
      socketTimeout: SILENCE_MS,
      reconnectStrategy: (retries) =>
        !connected && retries >= FIRST_ATTEMPTS
          ? false
          : Math.min(50 * 2 ** retries, LONGEST_WAIT_MS) + Math.random() * 200,
    },
  });
  client.on('error', (error: Error & { code?: string }) => {
    // Every attempt reports an error. One line for each loss is enough.
    if (lost) return;
    lost = true;
    logger.warn(
      { purpose, code: error.code, reason: error.message },
      'There is no connection to Redis'
    );
  });
  client.on('ready', () => {
    if (lost) logger.info({ purpose }, 'The connection to Redis is back');
    connected = true;
    lost = false;
  });
  return client;
};

export const redis = createRedisClient('commands');

export const initRedis = async () => {
  await redis.connect();
};
