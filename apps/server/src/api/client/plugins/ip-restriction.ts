import type { FastifyPluginCallback, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { ApiErrorCode } from '@colanode/core';
import { config } from '@colanode/server/lib/config';
import { normalizeAddress } from '@colanode/server/lib/ip-restriction/addresses';
import { isForwarded } from '@colanode/server/lib/ip-restriction/obstacles';
import { runFromAddress } from '@colanode/server/lib/request-address';
import { ipRestriction } from '@colanode/server/services/ip-restriction-service';

const isLoopback = (address: string | null) =>
  address === '::1' || !!address?.startsWith('127.');

/**
 * The health check of the Compose files asks from inside the container. It is
 * the only request that is let in from elsewhere, and it reads no user data.
 */
const isHealthCheck = (request: FastifyRequest) => {
  const prefix = config.pathPrefix ? `/${config.pathPrefix}` : '';
  return (
    request.method === 'GET' &&
    request.url === `${prefix}/config` &&
    isLoopback(normalizeAddress(request.raw.socket.remoteAddress)) &&
    !isForwarded(request)
  );
};

const ipRestrictionGuardCallback: FastifyPluginCallback = (
  fastify,
  _,
  done
) => {
  fastify.addHook('onReady', () => ipRestriction.start());
  fastify.addHook('onClose', async () => ipRestriction.stop());

  // One place for every route, WebSocket and unknown URL, so that a route
  // added later cannot be forgotten.
  fastify.addHook('onRequest', async (request, reply) => {
    const ip = normalizeAddress(request.client.ip);
    const verdict = ipRestriction.check(ip);
    if (verdict === 'allowed' || isHealthCheck(request)) return;

    // Sent as text, because a route's own response schema would drop `ip`.
    reply
      .header('Cache-Control', 'no-store')
      .type('application/json; charset=utf-8');
    if (verdict === 'unknown')
      return reply.code(503).send(
        JSON.stringify({
          code: ApiErrorCode.Unknown,
          message: 'The server is not ready. Please try again shortly.',
        })
      );
    ipRestriction.countRefused(ip);
    return reply.code(403).send(
      JSON.stringify({
        code: ApiErrorCode.IpNotAllowed,
        message: `This server cannot be used from here. Give your administrator your IP address${ip ? `, ${ip}` : ''}.`,
        ip,
      })
    );
  });

  // Not earlier: reading the request body would lose it.
  fastify.addHook('preHandler', (request, _reply, next) => {
    runFromAddress(normalizeAddress(request.client.ip), next);
  });

  done();
};

export const ipRestrictionGuard = fp(ipRestrictionGuardCallback);
