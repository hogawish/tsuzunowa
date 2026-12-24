// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

export class NotionReadError extends Error {
  constructor(status) {
    super(
      'Notion read failed (' +
        status +
        '). Check the integration and page access.'
    );
    this.status = status;
  }
}

export class NotionRateError extends Error {
  constructor(blocked, retryAt, scope = 'connection') {
    super(blocked ? 'notion-request-blocked' : 'notion-request-deferred');
    this.blocked = blocked;
    this.retryAt = retryAt;
    this.scope = scope;
    this.providerResponse = false;
  }
}

// Read a bounded error envelope. Provider bodies may contain private values;
// retain only the documented control signals, never the body or message.
export async function rateAdvice(response, attempt) {
  let body;
  const reader = response.body?.getReader();
  if (reader) {
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 8192) throw Error();
        chunks.push(value);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // An unclassifiable 429 must not accidentally retry a blocked request.
      if (response.status === 429)
        return { blocked: true, retryAt: 0, scope: 'connection' };
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  const reason = body?.additional_data?.rate_limit_reason;
  const blocked = reason === 'public_api_request_blocked';
  const scope =
    reason === 'public_api_space_request_rate_limit'
      ? 'workspace'
      : reason === 'public_api_endpoint_rate_limit'
        ? 'endpoint'
        : 'connection';
  const raw =
    response.headers.get('retry-after') ?? body?.additional_data?.retry_after;
  const seconds =
    raw !== undefined && raw !== null && /^\d+$/.test(String(raw))
      ? Number(raw)
      : Math.min(30, 2 ** attempt);
  if (!Number.isSafeInteger(seconds) || seconds > 31536000)
    return { blocked: true, retryAt: 0, scope: 'connection' };
  const retryAt =
    Date.now() +
    Math.max(1, Number.isSafeInteger(seconds) ? seconds : 30) * 1000;
  return { blocked, retryAt, scope };
}

export function createNotionApi(
  token,
  { request = fetch, delay = wait, beforeRequest, onRateLimit } = {}
) {
  assert(
    token,
    'Set NOTION_MIGRATION_TOKEN to a read-only Notion integration token'
  );
  const headers = {
    Authorization: 'Bearer ' + token,
    'Notion-Version': '2026-03-11',
  };
  async function get(path, { query, version } = {}) {
    for (let attempt = 0; attempt < 5; attempt++) {
      await beforeRequest?.(path);
      const response = await request('https://api.notion.com/v1' + path, {
        headers: {
          ...headers,
          ...(version && { 'Notion-Version': version }),
          ...(query && { 'Content-Type': 'application/json' }),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
        ...(query && { method: 'POST', body: JSON.stringify(query) }),
      });
      if (response.ok)
        return response.json().catch(() => {
          throw new Error('Notion returned an invalid response');
        });
      if ([429, 529].includes(response.status)) {
        const advice = await rateAdvice(response, attempt);
        await onRateLimit?.(advice, path);
        if (advice.blocked || advice.retryAt - Date.now() > 600000)
          throw new NotionRateError(
            advice.blocked,
            advice.retryAt,
            advice.scope
          );
        if (attempt === 4) throw new NotionReadError(response.status);
        await delay(Math.max(0, advice.retryAt - Date.now()));
        continue;
      }
      if (
        ![429, 500, 502, 503, 504, 529].includes(response.status) ||
        attempt === 4
      )
        throw new NotionReadError(response.status);
      const advice = await rateAdvice(response, attempt);
      await onRateLimit?.(advice, path);
      if (advice.retryAt - Date.now() > 600000)
        throw new NotionRateError(false, advice.retryAt, advice.scope);
      await delay(
        Math.max(0, advice.retryAt - Date.now()) +
          Math.floor(Math.random() * 250)
      );
    }
  }

  async function* paginate(path, { query = false, params = {}, version } = {}) {
    let cursor;
    const visited = new Set();
    do {
      const input = {
        ...params,
        page_size: 100,
        ...(cursor && { start_cursor: cursor }),
      };
      const result = query
        ? await get(path, { query: input, version })
        : await get(path + '?' + new URLSearchParams(input), { version });
      assert(
        result.request_status?.type !== 'incomplete' &&
          !result.request_status?.incomplete_reason,
        'Notion returned only part of the requested collection'
      );
      assert(
        Array.isArray(result.results) && typeof result.has_more === 'boolean',
        'Notion returned an invalid paginated response'
      );
      yield* result.results;
      if (!result.has_more) break;
      cursor = result.next_cursor;
      assert(
        cursor && !visited.has(cursor),
        'Notion pagination did not advance'
      );
      visited.add(cursor);
    } while (cursor);
  }

  return { get, paginate };
}
