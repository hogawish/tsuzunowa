import { createHash } from 'node:crypto';
import http from 'node:http';

import { expect, it, vi } from 'vitest';

import { ProviderSignInService } from '../../../desktop/src/main/provider-sign-in';

const START = 'https://server.example/client/v1/auth/provider/start';
const TICKET = 't'.repeat(43);

const setup = () => {
  const opened: URL[] = [];
  const service = new ProviderSignInService(
    (address) => opened.push(new URL(address)),
    (address) => address === START
  );
  return { service, opened };
};

const get = (port: string, path: string, host = `127.0.0.1:${port}`) =>
  new Promise<number>((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, headers: { host } }, (response) => {
        response.resume();
        resolve(response.statusCode!);
      })
      .on('error', reject);
  });

const open = async () => {
  const { service, opened } = setup();
  const { id, challenge } = service.prepare();
  const answer = service.open({ id, startUrl: START, purpose: 'sign-in' });
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  const port = opened[0]!.searchParams.get('port')!;
  return { service, id, challenge, answer, port, address: opened[0]! };
};

it('sends the browser to the server with the challenge and hands over the ticket', async () => {
  const { address, challenge, answer, port } = await open();
  expect(address.origin + address.pathname).toBe(START);
  expect(address.searchParams.get('purpose')).toBe('sign-in');
  expect(address.searchParams.get('challenge')).toBe(challenge);
  expect(await get(port, `/?ticket=${TICKET}`)).toBe(200);
  const result = await answer;
  if (!('ticket' in result)) throw new Error('No ticket');
  expect(result.ticket).toBe(TICKET);
  expect(createHash('sha256').update(result.verifier).digest('base64url')).toBe(
    challenge
  );
  await expect(get(port, '/')).rejects.toThrow();
});

it('keeps waiting when something else calls', async () => {
  const { answer, port } = await open();
  expect(await get(port, '/favicon.ico')).toBe(404);
  expect(await get(port, '/?ticket=short')).toBe(404);
  expect(await get(port, `/?ticket=${TICKET}`, 'other.example')).toBe(404);
  expect(await get(port, '/?problem=cancelled')).toBe(200);
  expect(await answer).toEqual({ problem: 'cancelled' });
});

it('stops waiting when the person cancels', async () => {
  const { service, id, answer, port } = await open();
  service.cancel(id);
  expect(await answer).toEqual({ problem: 'cancelled' });
  await expect(get(port, '/')).rejects.toThrow();
});

it('opens only addresses of servers it knows, and each sign-in once', async () => {
  const { service, opened } = setup();
  const { id } = service.prepare();
  expect(
    await service.open({
      id,
      startUrl: 'https://other.example/client/v1/auth/provider/start',
      purpose: 'sign-in',
    })
  ).toEqual({ problem: 'failed' });
  expect(
    await service.open({ id: 'unknown', startUrl: START, purpose: 'sign-in' })
  ).toEqual({ problem: 'cancelled' });
  expect(opened).toHaveLength(0);
});
