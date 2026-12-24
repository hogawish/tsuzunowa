import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod/v4';

import { AgentInputError } from '@colanode/core';
import { agentId } from '@colanode/server/lib/agent-keys';
import { isDeviceApiRateLimited } from '@colanode/server/lib/rate-limits';

export const agentNodeParams = z.object({
  workspaceId: agentId,
  nodeId: agentId,
});
export const agentRevision = z
  .string()
  .regex(/^\d+$/, 'Use the revision returned by the server');

export const guardAgentRequests = (instance: FastifyInstance) =>
  instance.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (await isDeviceApiRateLimited('agent-ip:' + request.ip))
      return reply.code(429).send({ message: 'Too many Agent API requests.' });
  });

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
