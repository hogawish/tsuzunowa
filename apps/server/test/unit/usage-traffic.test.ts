import { request, type RequestOptions } from 'node:http';
import { Readable } from 'node:stream';

import { fastify, type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recordTraffic, usageEnabled } from '../../src/lib/usage/collector';
import {
  getFileTrafficSpace,
  installHttpTraffic,
  meterRawTusResponse,
  setHttpTrafficTarget,
  websocketBytes,
} from '../../src/lib/usage/traffic';

vi.mock('../../src/lib/usage/collector', () => ({
  recordTraffic: vi.fn(),
  usageEnabled: vi.fn(() => true),
}));

describe('usage traffic', () => {
  const record = vi.mocked(recordTraffic);
  let app: FastifyInstance;

  beforeEach(() => {
    record.mockClear();
    vi.mocked(usageEnabled).mockReturnValue(true);
    app = fastify();
    installHttpTraffic(app);
    app.addHook('onRequest', (request, _, done) => {
      if (request.headers.authorization === 'accepted') {
        Object.assign(request, {
          account: { id: 'verified-account' },
          workspace: { id: 'verified-workspace' },
        });
      }
      done();
    });
  });

  afterEach(() => app.close());

  const send = (
    url: string,
    options: RequestOptions = {},
    chunks: string[] = []
  ) =>
    new Promise<{ status: number | undefined; body: Buffer }>(
      (resolve, reject) => {
        const client = request(url, options, (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              body: Buffer.concat(chunks),
            })
          );
        });
        client.on('error', reject);
        for (const chunk of chunks) client.write(chunk);
        client.end();
      }
    );

  it('counts authenticated UTF-8 bodies with the server workspace', async () => {
    app.post('/:workspaceId', async (request) => request.body);
    const payload = '{"name":"例"}';
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const response = await send(
      address + '/untrusted-workspace',
      {
        method: 'POST',
        headers: {
          authorization: 'accepted',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      [payload]
    );
    expect(response.status).toBe(200);
    expect(record.mock.calls).toEqual([
      ['rx', Buffer.byteLength(payload), 'verified-workspace', undefined],
      ['tx', Buffer.byteLength(payload), 'verified-workspace', undefined],
    ]);
  });

  it('counts actual chunks for requests without Content-Length', async () => {
    app.post('/', async () => null);
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    await send(
      address,
      {
        method: 'POST',
        headers: {
          authorization: 'accepted',
          'content-type': 'application/json',
        },
      },
      ['{"name":', '"例"}']
    );
    expect(record).toHaveBeenCalledWith(
      'rx',
      Buffer.byteLength('{"name":"例"}'),
      'verified-workspace',
      undefined
    );
  });

  it('counts streamed downloads without copying their bodies', async () => {
    const payload = [Buffer.from('例'), Buffer.from([0, 1, 2])];
    app.get('/', async (request, reply) => {
      setHttpTrafficTarget(request, 'verified-space');
      return reply.send(Readable.from(payload));
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: 'accepted' };
    const response = await send(address, { headers });
    expect(response.body).toEqual(Buffer.concat(payload));
    expect(record.mock.calls).toEqual([
      ['tx', 6, 'verified-workspace', 'verified-space'],
    ]);
    record.mockClear();
    await send(address, { method: 'HEAD', headers });
    expect(record).not.toHaveBeenCalled();
  });

  it('counts confirmed TUS offset increments without trusting upload length', async () => {
    app.patch('/', async (request, reply) => {
      setHttpTrafficTarget(request, 'verified-space');
      meterRawTusResponse(request, reply.raw);
      reply.raw.writeHead(204, '', ['upload-offset', '1028']);
      reply.raw.end();
    });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const headers = {
      authorization: 'accepted',
      'upload-offset': '1024',
      'upload-length': '9999',
    };
    expect((await send(address, { method: 'PATCH', headers })).status).toBe(
      204
    );
    expect(record.mock.calls).toEqual([
      ['rx', 4, 'verified-workspace', 'verified-space'],
    ]);
  });

  it('does not attribute anonymous traffic', async () => {
    app.post('/', async () => 'hello');
    await app.inject({ method: 'POST', url: '/', payload: 'world' });
    expect(record).not.toHaveBeenCalled();
  });

  it('counts WebSocket buffers in bytes, including fragmented data', () => {
    const utf8 = Buffer.from('例');
    expect(websocketBytes(utf8)).toBe(3);
    expect(websocketBytes([utf8, Buffer.from('🚀')])).toBe(7);
    expect(websocketBytes(new ArrayBuffer(5))).toBe(5);
  });

  it('uses the verified file ancestry for Space attribution', () => {
    const space = {
      id: 'space',
      type: 'space' as const,
      workspace_id: 'workspace',
      root_id: 'space',
      parent_id: null,
    };
    const file = {
      id: 'file',
      type: 'file' as const,
      workspace_id: 'workspace',
      root_id: 'space',
      parent_id: 'space',
    };
    expect(getFileTrafficSpace([space, file], 'file')).toBe('space');
    expect(
      getFileTrafficSpace([space, { ...file, parent_id: 'moved' }], 'file')
    ).toBeUndefined();
    expect(
      getFileTrafficSpace([{ ...space, type: 'chat' }, file], 'file')
    ).toBeUndefined();
  });
});
