import type { FastifyReply } from 'fastify';

import { ApiErrorCode } from '@colanode/core';

const retryAfterSeconds = 60;

// Read by every upload that begins, so it is kept here and not looked up. Only
// the service that moves files away ever sets it.
let low = false;

export const doUploadsWait = () => low;

export const setDiskLow = (value: boolean) => {
  low = value;
};

/**
 * Turns an upload away before it begins, while files that were moved away make
 * room for it. Null when there is room. One that has begun is not cut off.
 */
export const askToWaitForRoom = (method: string, reply: FastifyReply) =>
  low && method === 'POST'
    ? reply
        .header('Tus-Resumable', '1.0.0')
        .header('Retry-After', String(retryAfterSeconds))
        .code(429)
        .send({
          code: ApiErrorCode.ServerStorageLow,
          message: 'The server is making room. The upload will start later.',
        })
    : null;
