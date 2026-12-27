import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * An S3 that lives in memory. It lists two objects at a time. The key `reader`
 * may only read.
 */
export const startFakeS3 = async () => {
  const objects = new Map<string, Buffer>();
  const faults = {
    status: 0,
    ignoreIfNoneMatch: false,
    /** Answers once it has every byte, not once the request is over. */
    answerEarly: false,
  };
  const server = createServer(async (request, response) => {
    const key = decodeURIComponent(request.url!.split('?')[0]!);
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of request) {
        chunks.push(chunk as Buffer);
        const size = Number(request.headers['x-amz-decoded-content-length']);
        if (!faults.answerEarly || response.headersSent || !size) continue;
        const body = unchunk(Buffer.concat(chunks));
        if (body.length < size) continue;
        objects.set(key, body);
        response.writeHead(200, { etag: '"x"' }).end();
      }
    } catch {
      return; // The sender broke it off. Nothing is kept.
    }
    if (response.headersSent) return;
    const fail = (status: number, code: string) =>
      response
        .writeHead(status, { 'content-type': 'application/xml' })
        .end(
          request.method === 'HEAD'
            ? undefined
            : `<?xml version="1.0"?><Error><Code>${code}</Code></Error>`
        );
    if (faults.status) return fail(faults.status, 'Fault');
    if (
      ['PUT', 'POST', 'DELETE'].includes(request.method!) &&
      request.headers.authorization?.includes('Credential=reader/')
    )
      return fail(403, 'AccessDenied');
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
    const query = new URL(request.url!, 'http://localhost').searchParams;
    if (query.has('list-type')) {
      const bucket = key.replace(/\/?$/, '/');
      const all = [...objects]
        .map(
          ([name, body]) => [name.slice(bucket.length), body.length] as const
        )
        .filter(([name]) => name.startsWith(query.get('prefix') ?? ''))
        .filter(([name]) => name > (query.get('continuation-token') ?? ''))
        .sort(([a], [b]) => (a < b ? -1 : 1));
      const page = all.slice(0, 2);
      const more = all.length > page.length;
      return response
        .writeHead(200, { 'content-type': 'application/xml' })
        .end(
          `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${
            more
              ? `<NextContinuationToken>${page.at(-1)![0]}</NextContinuationToken>`
              : ''
          }${page
            .map(
              ([name, size]) =>
                `<Contents><Key>${name}</Key><Size>${size}</Size></Contents>`
            )
            .join('')}</ListBucketResult>`
        );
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
