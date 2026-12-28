import { Readable } from 'node:stream';

import { fastify, type FastifyInstance } from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { UserStatus, WorkspaceStatus } from '@colanode/core';
import { staticSiteRoutes } from '@colanode/server/api/client/routes/static-sites';
import {
  openSite,
  takeSiteTicket,
} from '@colanode/server/lib/static-site/download';
import { SiteRefusedError } from '@colanode/server/lib/static-site/run';

const found = vi.hoisted(() => ({ member: undefined as object | undefined }));
vi.mock('@colanode/server/data/database', () => {
  const query: Record<string, unknown> = {
    executeTakeFirst: async () => found.member,
  };
  for (const step of ['innerJoin', 'select', 'where'])
    query[step] = () => query;
  return {
    database: { selectFrom: () => query, destroy: async () => {} },
  };
});
vi.mock('@colanode/server/lib/groups', () => ({}));
vi.mock('@colanode/server/lib/static-site/access', () => ({}));
vi.mock('@colanode/server/lib/static-site/kept', () => ({}));
vi.mock('@colanode/server/lib/static-site/run', () => ({
  SiteRefusedError: class extends Error {
    constructor(_: string, message: string) {
      super(message);
    }
  },
}));
vi.mock('@colanode/server/lib/static-site/read-site', () => ({
  SiteUnavailableError: class extends Error {},
}));
vi.mock('@colanode/server/lib/static-site/download', () => ({
  openSite: vi.fn(),
  takeSiteTicket: vi.fn(),
}));

const member = {
  status: WorkspaceStatus.Active,
  user_role: 'guest',
  user_status: UserStatus.Active,
};
let app: FastifyInstance;
const download = (method: 'GET' | 'HEAD' = 'GET') =>
  app.inject({ method, url: '/ticket' });

beforeAll(async () => {
  app = fastify();
  app.setSerializerCompiler(serializerCompiler);
  app.setValidatorCompiler(validatorCompiler);
  await app.register(staticSiteRoutes);
});
afterAll(() => app.close());
beforeEach(() => {
  vi.clearAllMocks();
  found.member = member;
  vi.mocked(takeSiteTicket).mockResolvedValue({ userId: 'me' } as never);
  vi.mocked(openSite).mockImplementation(async () => ({
    stream: Readable.from([Buffer.from('archive')]),
    name: '資料: "A"/B\'s\r\nX-Bad: 1',
  }));
});

it('sends the archive under the name of the page', async () => {
  const response = await download();
  expect(response.statusCode).toBe(200);
  expect(response.body).toBe('archive');
  expect(response.headers['content-type']).toBe('application/zip');
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.headers['x-bad']).toBeUndefined();
  const header = String(response.headers['content-disposition']);
  expect(decodeURIComponent(header.split("UTF-8''")[1]!)).toBe(
    "資料_ _A__B's__X-Bad_ 1.zip"
  );
});

it('gives nothing for a ticket that is used up', async () => {
  vi.mocked(takeSiteTicket).mockResolvedValue(null);
  expect((await download()).statusCode).toBe(404);
  expect(openSite).not.toHaveBeenCalled();
});

it.each([
  ['removed', undefined],
  ['without a role', { ...member, user_role: 'none' }],
  ['suspended', { ...member, user_status: UserStatus.Removed }],
])('gives nothing to a person who is %s by now', async (_, current) => {
  found.member = current;
  expect((await download()).statusCode).toBe(404);
  expect(openSite).not.toHaveBeenCalled();
});

it('says when too many are running, and keeps HEAD from using a ticket', async () => {
  vi.mocked(openSite).mockRejectedValue(new SiteRefusedError('busy', 'Busy'));
  expect((await download()).statusCode).toBe(429);
  vi.mocked(takeSiteTicket).mockClear();
  expect((await download('HEAD')).statusCode).toBe(404);
  expect(takeSiteTicket).not.toHaveBeenCalled();
});
