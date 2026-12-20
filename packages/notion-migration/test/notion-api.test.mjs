import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createNotionApi } from '../src/notion-api.mjs';

test('retries a read-only query after 529 and 429 using Retry-After', async () => {
  const waits = [],
    calls = [];
  const responses = [
    new Response('private upstream', {
      status: 529,
      headers: { 'retry-after': '2' },
    }),
    new Response('private upstream', {
      status: 429,
      headers: { 'retry-after': '3' },
    }),
    Response.json({ results: [], has_more: false }),
  ];
  const api = createNotionApi('synthetic-token', {
    request: async (url, options) => {
      calls.push({ url, options });
      return responses.shift();
    },
    delay: async (ms) => waits.push(ms),
  });
  await api.get('/data_sources/' + 'a'.repeat(32) + '/query', {
    query: { page_size: 100 },
  });
  assert.deepEqual(waits, [2000, 3000]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.options.method === 'POST'));
});

test('does not retry denied reads and never includes the upstream body in an error', async () => {
  let calls = 0;
  const api = createNotionApi('synthetic-token', {
    request: async () => {
      calls++;
      return new Response('private-email@example.test', { status: 403 });
    },
  });
  await assert.rejects(
    api.get('/users/me'),
    (err) => err.status === 403 && !err.message.includes('@')
  );
  assert.equal(calls, 1);
});

test('detects an incomplete collection even when has_more is false and no reason is provided', async () => {
  const api = createNotionApi('synthetic-token', {
    request: async () =>
      Response.json({
        results: [{ id: 'partial' }],
        has_more: false,
        request_status: { type: 'incomplete' },
      }),
  });
  let count = 0;
  await assert.rejects(async () => {
    for await (const _row of api.paginate('/data_sources/source/query', {
      query: true,
    })) {
      count++;
    }
  });
  assert.equal(count, 0);
});

test('does not spin through unbounded Retry-After or repeated server failure', async () => {
  let waits = 0,
    calls = 0;
  const api = createNotionApi('synthetic-token', {
    request: async () => {
      calls++;
      return new Response('', {
        status: 503,
        headers: { 'retry-after': '601' },
      });
    },
    delay: async () => {
      waits++;
    },
  });
  await assert.rejects(api.get('/users/me'));
  assert.equal(calls, 1);
  assert.equal(waits, 0);
  const bounded = createNotionApi('synthetic-token', {
    request: async () => {
      calls++;
      return new Response('', { status: 500 });
    },
    delay: async () => {},
  });
  await assert.rejects(bounded.get('/users/me'), (e) => e.status === 500);
  assert.equal(calls, 6);
});
