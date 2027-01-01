import { createHash, timingSafeEqual } from 'node:crypto';

import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod/v4';

import { AgentInputError } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import { redis } from '@colanode/server/data/redis';
import { agentId, readAgentCredential } from '@colanode/server/lib/agent-keys';
import {
  getDeviceApiRetryAfter,
  isDeviceApiRateLimited,
} from '@colanode/server/lib/rate-limits';

export const agentNodeParams = z.object({
  workspaceId: agentId,
  nodeId: agentId,
});
export const agentRevision = z
  .string()
  .regex(/^\d+$/, 'Use the revision returned by the server');

type Credential = NonNullable<ReturnType<typeof readAgentCredential>>;

const CONFIRMED_SECONDS = 60 * 60;
const confirmedKey = ({ id, hash }: Credential) =>
  `ak:${id}:${createHash('sha256').update(hash).digest('hex')}`;

/** Whether the credential is of a key that can be used now. */
const isUsable = async (
  { id, hash }: Credential,
  table: 'agent_keys' | 'agent_management_keys'
) => {
  const key = await database
    .selectFrom(table)
    .select(['secret_hash', 'expires_at', 'revoked_at'])
    .where('id', '=', id)
    .executeTakeFirst();
  return (
    !!key?.secret_hash &&
    !key.revoked_at &&
    key.expires_at > new Date() &&
    timingSafeEqual(
      Buffer.from(key.secret_hash, 'hex'),
      Buffer.from(hash, 'hex')
    )
  );
};

/**
 * Counts a request against its key, so that a busy agent does not stop the
 * others that share its address. Only a key that was confirmed before has a
 * counter of its own. Everything else is counted against the address first and
 * compared after that, so guessing a key gets no more attempts than before and
 * cannot use up the requests of the real one.
 *
 * This decides which counter to use and nothing else. Every route checks the
 * key itself, in the transaction that does the work.
 */
export const guardAgentRequests = (instance: FastifyInstance) =>
  instance.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const { authorization } = request.headers;
    const content = readAgentCredential(authorization);
    const credential = content ?? readAgentCredential(authorization, true);
    const remembered = credential && confirmedKey(credential);
    const confirmed = !!remembered && (await redis.exists(remembered)) === 1;
    const counter = confirmed
      ? 'agent-key:' + credential!.id
      : 'agent-ip:' + request.ip;
    if (await isDeviceApiRateLimited(counter))
      return reply
        .code(429)
        .header('Retry-After', await getDeviceApiRetryAfter(counter))
        .send({ message: 'Too many Agent API requests.' });
    if (!remembered) return;
    if (
      await isUsable(
        credential!,
        content ? 'agent_keys' : 'agent_management_keys'
      )
    )
      await redis.set(remembered, '1', {
        expiration: { type: 'EX', value: CONFIRMED_SECONDS },
      });
    else if (confirmed) await redis.del(remembered);
  });

// The pool has ten connections unless the operator sets another number.
const LARGE_REQUESTS_AT_ONCE = 3;
let running = 0;
const waiting: (() => void)[] = [];

const withRoom = async <T>(work: () => Promise<T>): Promise<T> => {
  if (running < LARGE_REQUESTS_AT_ONCE) running++;
  // Whoever finishes hands its place over, so the count stays as it is.
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
};

const turns = new Map<string, Promise<unknown>>();

/**
 * Runs the large requests of one key one after another. The row of the key is
 * locked for as long as a request takes, and each request that waits for it
 * holds a database connection, which everybody else needs as well. Several keys
 * together leave connections free too, and as each has one request in the queue
 * at most, they take turns.
 */
export const inTurnOfKey = async <T>(
  authorization: string | undefined,
  work: () => Promise<T>
): Promise<T> => {
  const credential = readAgentCredential(authorization);
  if (!credential) return work();
  const key = confirmedKey(credential);
  const start = () => withRoom(work);
  const mine = (turns.get(key) ?? Promise.resolve()).then(start, start);
  turns.set(key, mine);
  try {
    return await mine;
  } finally {
    if (turns.get(key) === mine) turns.delete(key);
  }
};

/**
 * Answers a request that cannot be stored with the part to correct. The error
 * leaves the transaction first, so nothing of the request has been written.
 */
export const answerAgentInput = async (
  reply: FastifyReply,
  work: () => Promise<unknown>
) => {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof AgentInputError)) throw error;
    return reply.code(422).send({
      message: 'Nothing was written. Correct the request and send it again.',
      errors: [{ path: error.path, message: error.message }],
    });
  }
};
