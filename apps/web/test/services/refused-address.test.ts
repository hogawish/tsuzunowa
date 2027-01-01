import ky, { HTTPError } from 'ky';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SpaceCreationQueryHandler } from '@colanode/client/handlers/queries/workspaces/space-creation';
import { WorkspaceRootHeadersQueryHandler } from '@colanode/client/handlers/queries/workspaces/workspace-root-headers';
import { eventBus } from '@colanode/client/lib/event-bus';
import {
  AddressRefusedError,
  parseApiError,
  refusalOptions,
} from '@colanode/client/lib/ky';
import { AccountSocket } from '@colanode/client/services/accounts/account-socket';
import type { AppService } from '@colanode/client/services/app-service';
import { ServerService } from '@colanode/client/services/server-service';
import type { Event } from '@colanode/client/types';

const sockets = vi.hoisted(() => [] as FakeSocket[]);
interface FakeSocket {
  readyState: number;
  onopen?: () => void;
  onclose?: (event: { code: number }) => void;
}
vi.mock('isomorphic-ws', () => ({
  default: class {
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    constructor() {
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
    }
  },
}));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
const refused = () =>
  json(403, {
    code: 'ip_not_allowed',
    message: 'This server cannot be used from here.',
    ip: '192.0.2.7',
  });
const forbidden = () => json(403, { code: 'forbidden', message: 'No.' });
const config = () => json(200, { name: 'Test', avatar: '', version: 'local' });

const answer = vi.fn<(request: Request) => Promise<Response>>();
const events: Event[] = [];
let subscription: string;

beforeEach(() => {
  answer.mockReset();
  events.length = 0;
  sockets.length = 0;
  vi.stubGlobal('fetch', answer);
  subscription = eventBus.subscribe((event) => events.push(event));
});
afterEach(() => {
  eventBus.unsubscribe(subscription);
  vi.unstubAllGlobals();
});

const createServer = () => {
  const write = {
    updateTable: () => write,
    returningAll: () => write,
    set: () => write,
    where: () => write,
    executeTakeFirst: async () => undefined,
  };
  return new ServerService({ database: write } as unknown as AppService, {
    domain: 'server.example.test',
    name: 'Test',
    avatar: '',
    attributes: '{}',
    version: 'local',
    created_at: new Date().toISOString(),
    synced_at: null,
  });
};

const createClient = (server: ServerService) =>
  ky
    .create(refusalOptions((_, { address }) => server.markRefused(address)))
    .extend({ prefixUrl: server.httpBaseUrl });

it('treats a refused address as a server that cannot be reached', async () => {
  const server = createServer();
  const client = createClient(server);
  answer.mockImplementation(async () => refused());

  const error = await client.get('v1/anything').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AddressRefusedError);
  expect(error).not.toBeInstanceOf(HTTPError);
  expect(await parseApiError(error)).toEqual({
    code: 'ip_not_allowed',
    message: 'This server cannot be used from here.',
  });
  // Asking again would not help.
  expect(answer).toHaveBeenCalledOnce();
  expect(server.server.state).toMatchObject({
    isAvailable: false,
    refused: { address: '192.0.2.7' },
  });

  // Any other 403 is still about what this person may do.
  answer.mockImplementation(async () => forbidden());
  await expect(client.get('v1/anything')).rejects.toBeInstanceOf(HTTPError);
});

it('does not read a refused address as a missing right', async () => {
  const server = createServer();
  const workspace = {
    workspaceId: 'workspace',
    account: { client: createClient(server) },
  };
  const app = { getWorkspace: () => workspace } as unknown as AppService;
  const headers = () =>
    new WorkspaceRootHeadersQueryHandler(app).handleQuery({
      type: 'workspace.root.headers',
      userId: 'user',
    } as never);
  const creation = () =>
    new SpaceCreationQueryHandler(app).handleQuery({
      type: 'workspace.space-creation',
      userId: 'user',
    } as never);

  answer.mockImplementation(async () => forbidden());
  expect(await headers()).toEqual({ kind: 'denied' });
  expect(await creation()).toBeNull();

  answer.mockImplementation(async () => refused());
  expect(await headers()).toEqual({ kind: 'unavailable' });
  await expect(creation()).rejects.toBeInstanceOf(AddressRefusedError);
});

it('shows the refusal until the server answers again', async () => {
  const server = createServer();
  answer.mockImplementation(async () => refused());
  expect(await server.sync()).toBe(false);
  expect(server.server.state?.refused).toEqual({ address: '192.0.2.7' });

  // Offline is something else.
  answer.mockImplementation(async () => {
    throw new TypeError('Failed to fetch');
  });
  expect(await server.sync()).toBe(false);
  expect(server.server.state?.refused).toBeNull();

  answer.mockImplementation(async () => config());
  expect(await server.sync()).toBe(true);
  expect(server.server.state).toMatchObject({
    isAvailable: true,
    refused: null,
  });
  expect(
    events
      .filter((event) => event.type === 'server.availability.changed')
      .map((event) => event.isAvailable)
  ).toEqual([false, true]);
}, 15_000);

it('stays signed in when the server closes the connection', async () => {
  const sync = vi.fn(async () => false);
  const requireReauthentication = vi.fn();
  const socket = new AccountSocket({
    id: 'account',
    token: 'token',
    server: {
      isAvailable: true,
      retryAt: 0,
      socketBaseUrl: 'wss://example.test',
      sync,
    },
    client: { post: () => ({ json: async () => ({ id: 'ticket' }) }) },
    requireReauthentication,
  } as never);

  const test = socket.testConnection(5000);
  await vi.waitFor(() => expect(sockets).toHaveLength(1));
  sockets[0]!.readyState = 1;
  sockets[0]!.onopen?.();
  expect(await test).toBe(true);

  sockets[0]!.readyState = 3;
  sockets[0]!.onclose?.({ code: 4003 });
  expect(sync).toHaveBeenCalledOnce();
  expect(requireReauthentication).not.toHaveBeenCalled();
  expect(events.at(-1)?.type).toBe('account.connection.closed');
});

it('reports a new connection that does not open', async () => {
  const socket = new AccountSocket({
    id: 'account',
    token: 'token',
    server: {
      isAvailable: true,
      retryAt: 0,
      socketBaseUrl: 'wss://example.test',
    },
    client: { post: () => ({ json: async () => ({ id: 'ticket' }) }) },
  } as never);
  expect(await socket.testConnection(200)).toBe(false);
});
