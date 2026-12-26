import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** An S3 that lives in memory: PUT, GET, HEAD, DELETE and `If-None-Match`. */
export const startFakeS3 = async () => {
  const objects = new Map<string, Buffer>();
  const faults = { status: 0, ignoreIfNoneMatch: false };
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(request.url!.split('?')[0]!);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const fail = (status: number, code: string) =>
      response
        .writeHead(status, { 'content-type': 'application/xml' })
        .end(
          request.method === 'HEAD'
            ? undefined
            : `<?xml version="1.0"?><Error><Code>${code}</Code></Error>`
        );
    if (faults.status) return fail(faults.status, 'Fault');
    const found = objects.get(key);
    if (request.method === 'PUT') {
      if (
        found &&
        request.headers['if-none-match'] &&
        !faults.ignoreIfNoneMatch
      )
        return fail(412, 'PreconditionFailed');
      let body = Buffer.concat(chunks);
      if (String(request.headers['content-encoding']).includes('aws-chunked'))
        body = unchunk(body);
      objects.set(key, body);
      return response.writeHead(200, { etag: '"x"' }).end();
    }
    if (request.method === 'DELETE') {
      objects.delete(key);
      return response.writeHead(204).end();
    }
    if (!found) return fail(404, 'NoSuchKey');
    response.writeHead(200, { 'content-length': found.length });
    return response.end(request.method === 'HEAD' ? undefined : found);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    objects,
    faults,
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      const closed = new Promise((done) => server.close(done));
      server.closeAllConnections();
      return closed;
    },
  };
};

const unchunk = (body: Buffer) => {
  const parts: Buffer[] = [];
  for (let at = 0; ; ) {
    const end = body.indexOf('\r\n', at);
    const size = parseInt(body.toString('latin1', at, end), 16);
    if (!size) return Buffer.concat(parts);
    parts.push(body.subarray(end + 2, end + 2 + size));
    at = end + 2 + size + 2;
  }
};
