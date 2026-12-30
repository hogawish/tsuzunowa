import { FastifyPluginCallback, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { ApiHeader, trimString } from '@colanode/core';
import { config } from '@colanode/server/lib/config';
import { ClientContext, ClientType } from '@colanode/server/types/api';

declare module 'fastify' {
  interface FastifyRequest {
    client: ClientContext;
  }
}

const getHeaderAsString = (
  request: FastifyRequest,
  header: string
): string | undefined => {
  const value = request.headers[header.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
};

const getClientIp = (request: FastifyRequest): string => {
  // Fastify walks the forwarded addresses back from the peer and stops at the
  // first one that is not a configured proxy.
  if (config.trustedProxies) return request.ip;

  const ipValue =
    getHeaderAsString(request, 'cf-connecting-ip') ||
    getHeaderAsString(request, 'x-forwarded-for') ||
    request.ip;
  return ipValue.split(',')[0]!;
};

const clientDecoratorCallback: FastifyPluginCallback = (fastify, _, done) => {
  if (!fastify.hasRequestDecorator('client')) {
    fastify.decorateRequest('client');
  }

  fastify.addHook('onRequest', async (request) => {
    const ip = getClientIp(request);
    const platform = getHeaderAsString(request, ApiHeader.ClientPlatform);
    const version = getHeaderAsString(request, ApiHeader.ClientVersion);
    const type = getHeaderAsString(request, ApiHeader.ClientType);

    request.client = {
      ip,
      platform: trimString(platform || 'unknown', 255),
      version: trimString(version || 'unknown', 255),
      type: (type as ClientType) || 'web',
    };
  });

  done();
};

export const clientDecorator = fp(clientDecoratorCallback);
