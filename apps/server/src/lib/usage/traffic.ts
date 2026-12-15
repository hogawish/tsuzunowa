import type {
  OutgoingHttpHeader,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import { Readable } from 'node:stream';

import type { FastifyInstance, FastifyRequest } from 'fastify';

import type { SelectNode } from '@colanode/server/data/schema';

import { recordTraffic, usageEnabled } from './collector';

type HttpTraffic = {
  received: number;
  sent?: number;
  spaceId?: string;
};

declare module 'fastify' {
  interface FastifyRequest {
    usageTraffic: HttpTraffic | null;
  }
}

const byteCount = (value: unknown): number => {
  if (typeof value !== 'string' && typeof value !== 'number') return 0;
  if (typeof value === 'string' && !/^\d+$/.test(value)) return 0;
  const count = Number(value);
  return Number.isSafeInteger(count) && count > 0 ? count : 0;
};

export const websocketBytes = (
  data: Buffer | ArrayBuffer | Buffer[]
): number =>
  Array.isArray(data)
    ? data.reduce((size, chunk) => size + chunk.byteLength, 0)
    : data.byteLength;

const countStream = (
  source: Readable,
  count: (bytes: number) => void
): Readable =>
  Readable.from(
    (async function* () {
      for await (const chunk of source) {
        count(
          typeof chunk === 'string'
            ? Buffer.byteLength(chunk)
            : chunk.byteLength
        );
        yield chunk;
      }
    })(),
    { objectMode: false }
  );

// Call after the route has authorized access to the target from server data.
export const setHttpTrafficTarget = (
  request: FastifyRequest,
  spaceId: string | undefined
): void => {
  if (!request.usageTraffic) return;
  request.usageTraffic.spaceId = spaceId;
};

export const captureTusResponse = (
  request: FastifyRequest,
  statusCode: number,
  uploadOffset: unknown,
  contentLength: unknown
): void => {
  const traffic = request.usageTraffic;
  if (!traffic) return;
  traffic.sent = byteCount(contentLength);
  if (statusCode < 200 || statusCode >= 300) return;

  // Successful TUS replies acknowledge the actual new datastore offset.
  const offset = byteCount(uploadOffset);
  if (request.method === 'PATCH') {
    traffic.received = Math.max(
      0,
      offset - byteCount(request.headers['upload-offset'])
    );
  } else if (request.method === 'POST') {
    traffic.received = offset;
  }
};

export const meterRawTusResponse = (
  request: FastifyRequest,
  response: ServerResponse
): void => {
  if (!request.usageTraffic) return;
  const { writeHead } = response;
  // TUS writes directly to the Node response and supplies uncached headers.
  response.writeHead = (
    statusCode: number,
    ...args: (string | OutgoingHttpHeaders | OutgoingHttpHeader[] | undefined)[]
  ) => {
    const headers = args.at(-1);
    let uploadOffset: unknown;
    let contentLength: unknown;
    if (Array.isArray(headers)) {
      for (let index = 0; index < headers.length; index += 2) {
        const name = String(headers[index]).toLowerCase();
        if (name === 'upload-offset') uploadOffset = headers[index + 1];
        if (name === 'content-length') contentLength = headers[index + 1];
      }
    } else if (headers && typeof headers === 'object') {
      for (const [name, value] of Object.entries(headers)) {
        if (name.toLowerCase() === 'upload-offset') uploadOffset = value;
        if (name.toLowerCase() === 'content-length') contentLength = value;
      }
    }
    captureTusResponse(
      request,
      statusCode,
      uploadOffset ?? response.getHeader('upload-offset'),
      contentLength ?? response.getHeader('content-length')
    );
    return Reflect.apply(writeHead, response, [statusCode, ...args]);
  };
};

export const getFileTrafficSpace = (
  tree: readonly Pick<
    SelectNode,
    'id' | 'type' | 'workspace_id' | 'parent_id' | 'root_id'
  >[],
  fileId: string
): string | undefined => {
  const root = tree[0];
  if (
    root?.type !== 'space' ||
    root.parent_id !== null ||
    root.root_id !== root.id ||
    tree.at(-1)?.id !== fileId
  )
    return undefined;

  // Reject a stale path after a move. Every edge must match its live parent.
  for (let index = 1; index < tree.length; index++) {
    const parent = tree[index - 1]!;
    const node = tree[index]!;
    if (node.workspace_id !== root.workspace_id || node.parent_id !== parent.id)
      return undefined;
  }
  return root.id;
};

export const installHttpTraffic = (instance: FastifyInstance): void => {
  if (!usageEnabled()) return;
  instance.decorateRequest('usageTraffic', null);

  instance.addHook('preParsing', (request, _, payload, done) => {
    if (!request.account) return done(null, payload);
    const traffic: HttpTraffic = { received: 0 };
    request.usageTraffic = traffic;

    if (
      !request.headers['transfer-encoding'] ||
      request.headers['content-length'] !== undefined ||
      !(payload instanceof Readable) ||
      request.headers['content-type']?.startsWith(
        'application/offset+octet-stream'
      )
    ) {
      return done(null, payload);
    }
    done(
      null,
      countStream(payload, (bytes) => (traffic.received += bytes))
    );
  });

  instance.addHook('preValidation', (request, _, done) => {
    // Fastify's buffered body parser checks the declared length against bytes
    // received before this hook runs. The TUS streaming parser has no body.
    if (request.usageTraffic && request.body !== undefined) {
      request.usageTraffic.received =
        byteCount(request.headers['content-length']) ||
        request.usageTraffic.received;
    }
    done();
  });

  instance.addHook('onSend', (request, _, payload, done) => {
    if (!request.account || request.method === 'HEAD')
      return done(null, payload);
    const traffic =
      request.usageTraffic ?? (request.usageTraffic = { received: 0 });
    if (payload instanceof Readable) {
      traffic.sent = 0;
      const measured = countStream(payload, (bytes) => {
        traffic.sent = (traffic.sent ?? 0) + bytes;
      });
      measured.once('close', () => payload.destroy());
      payload.once('error', (error) => measured.destroy(error));
      return done(null, measured);
    }
    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      traffic.sent = Buffer.byteLength(payload);
    }
    done(null, payload);
  });

  instance.addHook('onResponse', (request, reply, done) => {
    if (request.account) {
      const traffic = request.usageTraffic;
      const workspaceId = request.workspace?.id;
      const spaceId = traffic?.spaceId;
      const { statusCode } = reply.raw;
      const received = traffic?.received ?? 0;
      if (received) recordTraffic('rx', received, workspaceId, spaceId);
      if (
        reply.raw.writableFinished &&
        request.method !== 'HEAD' &&
        statusCode >= 200 &&
        statusCode !== 204 &&
        statusCode !== 205 &&
        statusCode !== 304
      ) {
        const sent = traffic?.sent ?? 0;
        if (sent) recordTraffic('tx', sent, workspaceId, spaceId);
      }
    }
    done();
  });
};
