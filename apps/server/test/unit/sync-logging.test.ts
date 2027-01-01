import { Writable } from 'node:stream';

import pino from 'pino';
import { beforeEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { SocketContext } from '@colanode/server/types/sockets';

type LogRecord = {
  level: number;
  msg: string;
  [key: string]: unknown;
};

const records: LogRecord[] = [];

const sink = new Writable({
  write(chunk, _encoding, callback) {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim().length > 0) {
        records.push(JSON.parse(line) as LogRecord);
      }
    }

    callback();
  },
});

// A real pino, at debug, writing somewhere this test can read. Nothing about
// what the code under test logs is faked.
vi.mock('@colanode/server/lib/logger', () => ({
  createLogger: (name: string) => pino({ level: 'debug', name }, sink),
}));

vi.mock('@colanode/server/lib/config', () => ({
  config: {
    chat: { enabled: true },
    scopedDocumentSync: true,
    redis: { url: 'redis://127.0.0.1:6379', db: 0, eventsChannel: 'events' },
  },
}));

// The shared test setup initializes Redis before the test body. This suite
// exercises socket logging only and must never connect to a fixed port.
vi.mock('@colanode/server/data/redis', () => ({
  initRedis: async () => {},
  redis: { quit: async () => {} },
}));

const userId = '00000000000000000000000001us';
const workspaceId = '00000000000000000000000002wc';
const accountId = '00000000000000000000000003ac';
const sharedRootId = '00000000000000000000000004nd';
const otherRootId = '00000000000000000000000005nd';

const tables: Record<string, unknown[]> = {};

const resetTables = () => {
  tables.users = [
    {
      id: userId,
      workspace_id: workspaceId,
      account_id: accountId,
      status: 1,
      role: 'admin',
    },
  ];
  tables.collaborations = [{ node_id: sharedRootId, deleted_at: null }];
  tables.nodes = [{ id: sharedRootId, workspace_id: workspaceId }];
  tables.node_updates = Array.from({ length: 3 }, (_, index) => ({
    id: `nu${index}`,
    node_id: `n${index}`,
    root_id: sharedRootId,
    workspace_id: workspaceId,
    revision: BigInt(index + 1),
    data: Buffer.from([1, 2, 3, 4]),
    created_at: new Date('2026-12-22T00:00:00.000Z'),
    created_by: userId,
    merged_updates: null,
    document_id: null,
  }));
};

const buildQuery = (table: string): unknown => {
  const query: Record<string | symbol, unknown> = {};
  return new Proxy(query, {
    get(_target, property) {
      if (property === 'executeTakeFirst') {
        return async () => (tables[table] ?? [])[0];
      }

      if (property === 'execute') {
        return async () => tables[table] ?? [];
      }

      if (property === 'then') {
        return undefined;
      }

      return () => buildQuery(table);
    },
  });
};

vi.mock('@colanode/server/data/database', () => ({
  database: { selectFrom: (table: string) => buildQuery(table), destroy: async () => {} },
}));

vi.mock('@colanode/server/lib/sync-position', () => ({
  readSyncPosition: async () => ({ revision: '100', isHeld: false }),
}));

// The database above answers no hand-written query.
vi.mock('@colanode/server/lib/groups', async (original) => ({
  ...(await original<typeof import('@colanode/server/lib/groups')>()),
  findSyncReaders: async (_workspace: string, rootId: string) =>
    new Map(tables.nodes?.length ? [[userId, rootId]] : []),
}));

const { SocketConnection } =
  await import('@colanode/server/services/socket-connection');

const context: SocketContext = {
  id: '00000000000000000000000006sk',
  accountId,
  deviceId: '00000000000000000000000007de',
  client: { ip: '10.0.0.1', platform: 'web', version: '1.2.3', type: 'web' },
};

type Handlers = Record<string, (data: unknown) => void>;

const connect = () => {
  const handlers: Handlers = {};
  const sent: string[] = [];
  const socket = {
    on: (event: string, handler: (data: unknown) => void) => {
      handlers[event] = handler;
    },
    send: (payload: string) => {
      sent.push(payload);
    },
    close: () => {},
  } as unknown as WebSocket;

  const connection = new SocketConnection(context, socket, () => {});
  return { connection, handlers, sent };
};

const send = async (handlers: Handlers, message: unknown) => {
  handlers.message?.(Buffer.from(JSON.stringify(message)));
  // Let the handler's promise chain settle.
  await new Promise((resolve) => setTimeout(resolve, 20));
};

const syncInput = (id: string, input: unknown) => ({
  type: 'synchronizer.input',
  id,
  userId,
  cursor: '0',
  input,
});

const find = (msg: string) => records.filter((record) => record.msg === msg);

beforeEach(() => {
  records.length = 0;
  resetTables();
});

it('does not log malformed input or parser excerpts and limits repeated failures', async () => {
  const marker = 'SYNTHETIC_SECRET_MARKER';
  const { handlers } = connect();
  for (const value of [null, [], { type: 'synchronizer.input', input: null }, { type: marker }, { type: 'synchronizer.input', input: { type: marker } }]) {
    await send(handlers, value);
  }
  handlers.message?.(Buffer.from(`{${marker}`));
  for (let index = 0; index < 30; index++) handlers.message?.(Buffer.from(`{${marker}`));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(JSON.stringify(records)).not.toContain(marker);
  expect(find('sync.failed').length).toBeLessThanOrEqual(10);
});

it('does not log arbitrary lowercase types or event error properties', async () => {
  const marker = 'syntheticsecretmarker';
  const { connection, handlers } = connect();
  await send(handlers, { type: marker });
  await send(handlers, syncInput('bad-type', { type: marker }));
  const error = Object.assign(new Error(marker), { body: marker, key: marker });
  for (let index = 0; index < 30; index++) connection.logEventFailure(error);
  expect(JSON.stringify(records)).not.toContain(marker);
  expect(find('sync.failed').length).toBeLessThanOrEqual(10);
});

it('records the exact CI build version and desktop platform only in the expected format', () => {
  const ciVersion = `ci-${'a'.repeat(40)}`;
  const desktopContext = { ...context, client: { ...context.client, type: 'desktop' as const, platform: 'win32', version: ciVersion } };
  const socket = { on: () => {}, send: () => {}, close: () => {} } as unknown as WebSocket;
  new SocketConnection(desktopContext, socket, () => {});
  expect(find('sync.connection.opened').at(-1)).toMatchObject({ clientType: 'desktop', clientPlatform: 'win32', clientVersion: ciVersion });
});

it('reports the connection, the user behind it, and what was sent', async () => {
  const { connection, handlers } = connect();

  await send(
    handlers,
    syncInput('sync-1', { type: 'node.updates', rootId: sharedRootId })
  );
  handlers.close?.(undefined);

  const opened = find('sync.connection.opened');
  expect(opened).toHaveLength(1);
  expect(opened[0]).toMatchObject({
    accountId,
    deviceId: '00000000000000000000000007de',
    socketId: '00000000000000000000000006sk',
    clientType: 'web',
  });

  const attached = find('sync.user.attached');
  expect(attached).toHaveLength(1);
  expect(attached[0]).toMatchObject({
    userId,
    workspaceId,
    sharedRootCount: 1,
  });

  const closed = find('sync.connection.closed');
  expect(closed).toHaveLength(1);
  expect(closed[0]!.items).toBe(3);
  expect(closed[0]!.bytes).toBeGreaterThan(0);
  expect(closed[0]!.byInput).toMatchObject({ 'node.updates': { items: 3 } });
  expect(closed[0]!.bytesPerSecond).toBeGreaterThan(0);

  connection.close();
});

it('names the reason a request was refused instead of returning in silence', async () => {
  const { handlers } = connect();

  await send(
    handlers,
    syncInput('sync-2', { type: 'node.updates', rootId: otherRootId })
  );

  const dropped = find(
    'sync.request.dropped (first occurrence on this connection)'
  );
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toMatchObject({
    reason: 'root-not-shared',
    inputType: 'node.updates',
    rootId: otherRootId,
    userId,
  });
});

it('reports a refused request once per connection, however often it repeats', async () => {
  const { handlers } = connect();

  for (let attempt = 0; attempt < 25; attempt++) {
    await send(
      handlers,
      syncInput(`sync-${attempt}`, {
        type: 'node.updates',
        rootId: otherRootId,
      })
    );
  }

  expect(
    find('sync.request.dropped (first occurrence on this connection)')
  ).toHaveLength(1);
});

it('reports a root the server refuses to sync, which used to return in silence', async () => {
  // The user holds a collaboration for the root, so the request is built,
  // but the access check says no. The client is left waiting for a stream
  // that will never start; before this it left nothing behind to explain it.
  tables.nodes = [];
  const { handlers } = connect();

  await send(
    handlers,
    syncInput('sync-5', { type: 'node.updates', rootId: sharedRootId })
  );

  const dropped = find(
    'sync.request.dropped (first occurrence on this connection)'
  );
  expect(dropped).toHaveLength(1);
  expect(dropped[0]).toMatchObject({
    reason: 'no-access',
    inputType: 'node.updates',
    rootId: sharedRootId,
    userId,
    workspaceId,
  });
});

it('reports a user the server will not serve', async () => {
  tables.users = [];
  const { handlers } = connect();

  await send(
    handlers,
    syncInput('sync-3', { type: 'node.updates', rootId: sharedRootId })
  );

  expect(
    find('sync.request.dropped (first occurrence on this connection)')[0]
  ).toMatchObject({ reason: 'user-not-found', userId });
});

it('reports a message it cannot parse rather than throwing into the socket', async () => {
  const { handlers } = connect();

  handlers.message?.(Buffer.from('{ not json'));
  await new Promise((resolve) => setTimeout(resolve, 20));

  const failed = find('sync.failed');
  expect(failed).toHaveLength(1);
  expect(failed[0]).toMatchObject({ stage: 'parse-message' });
});

it('keeps content and personal details out of every line it writes', async () => {
  const { handlers } = connect();

  await send(
    handlers,
    syncInput('sync-4', { type: 'node.updates', rootId: sharedRootId })
  );
  handlers.close?.(undefined);

  const text = JSON.stringify(records);
  expect(text).not.toContain('10.0.0.1');
  expect(text).not.toContain('@');
  // The node payloads that were streamed must not appear in the log.
  expect(text).not.toContain('AQIDBA');
});

