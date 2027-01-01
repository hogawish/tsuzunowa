import { HTTPError } from 'ky';
import { expect, it } from 'vitest';

import { AddressRefusedError, isRefusal } from '@colanode/client/lib/ky';

const answer = (status: number) =>
  new HTTPError(
    new Response(null, { status }),
    new Request('http://localhost/'),
    {} as never
  );

it('takes only an answer of the server for a refusal', () => {
  for (const status of [400, 401, 403, 404, 410])
    expect(isRefusal(answer(status)), String(status)).toBe(true);
  for (const status of [408, 425, 429, 500, 502, 503, 504])
    expect(isRefusal(answer(status)), String(status)).toBe(false);
  expect(isRefusal(new TypeError('Failed to fetch'))).toBe(false);
  expect(isRefusal(new AddressRefusedError('Not from here', null))).toBe(false);
});
