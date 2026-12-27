import http from 'node:http';
import net, { type AddressInfo } from 'node:net';

import { expect, it, vi } from 'vitest';

import {
  countAccepted,
  QueryCounter,
  Readings,
} from '@colanode/server/lib/usage/readings';

const at = (seconds: number) =>
  [new Date(seconds * 1000), seconds * 1000] as const;

it('keeps each number as it was, and says what it cannot know', () => {
  const readings = new Readings(new Date(0));
  const ids = ['app.memory', 'app.sent', 'app.received'];
  const add = (
    second: number,
    memory: number | undefined,
    counters: Record<string, number>
  ) =>
    readings.add(
      ids,
      {
        levels: memory === undefined ? {} : { 'app.memory': memory },
        counters,
      },
      ...at(second)
    );
  add(1, 7, { 'app.sent': 100 });
  add(31.5, undefined, { 'app.sent': 100, 'app.received': 5 });
  add(61.5, 0, { 'app.sent': 3, 'app.received': 12 });
  const rows = readings.drain();
  expect(rows.map(({ seconds }) => seconds)).toEqual([null, 30.5, 30]);
  expect(rows.map(({ measured }) => measured)).toEqual([
    // Nothing to compare with yet, and one that could not be read.
    { 'app.memory': 7, 'app.sent': 'restart', 'app.received': null },
    { 'app.memory': null, 'app.sent': 0, 'app.received': 'restart' },
    // The counter went back, so it started again.
    { 'app.memory': 0, 'app.sent': 'restart', 'app.received': 7 },
  ]);
  expect(readings.drain()).toEqual([]);

  readings.restore(rows);
  add(91.5, 1, {});
  expect(readings.drain().map((row) => row.at)).toEqual(
    [1, 31.5, 61.5, 91.5].map((second) => at(second)[0].toISOString())
  );
});

it('counts queries and keeps the slowest, but not its own', () => {
  const counter = new QueryCounter();
  const query = (sql: string, queryDurationMillis: number) =>
    counter.record({ query: { sql }, queryDurationMillis });
  query('SELECT 1', 4.5);
  query('SELECT 2', 1);
  query('/* usage */ SELECT 3', 99);
  const counters = { queries: 2, 'query.time': 5500 };
  expect(counter.read()).toEqual({
    levels: { 'query.longest': 4.5 },
    counters,
  });
  // No query since then is not a query that took no time.
  expect(counter.read()).toEqual({ levels: {}, counters });
});

it('counts what passes after an upgrade while the connection stays open', async () => {
  const server = http.createServer();
  server.on('upgrade', (_, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\n\r\n');
    socket.on('data', () => {});
    socket.on('end', () => socket.destroy());
    socket.write(Buffer.alloc(300_000));
  });
  const read = countAccepted(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  const client = net.connect(port, '127.0.0.1');
  client.on('data', () => {});
  client.write(
    'GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
  );
  await vi.waitFor(() =>
    expect(read()['traffic.sent']).toBeGreaterThanOrEqual(300_000)
  );
  client.write(Buffer.alloc(200_000));
  await vi.waitFor(() =>
    expect(read()['traffic.received']).toBeGreaterThanOrEqual(200_000)
  );
  expect(client.destroyed).toBe(false);
  client.end();
  await new Promise((done) => server.close(done));
});

it('counts the bytes of accepted connections, open or closed', async () => {
  const body = Buffer.alloc(300_000, 1);
  const server = http.createServer(async (request, response) => {
    for await (const _ of request);
    response.end(body);
  });
  const read = countAccepted(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async () =>
    (
      await fetch(url, { method: 'POST', body: body.subarray(0, 200_000) })
    ).arrayBuffer();
  await send();
  const open = read();
  // The rest is the head of each message.
  const near = (value: number, bytes: number) => {
    expect(value).toBeGreaterThanOrEqual(bytes);
    expect(value).toBeLessThan(bytes + 1000);
  };
  near(open['traffic.received']!, 200_000);
  near(open['traffic.sent']!, 300_000);
  await send();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  const closed = read();
  near(closed['traffic.received']!, 400_000);
  near(closed['traffic.sent']!, 600_000);
});
