// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';

class NotionReadError extends Error {
  constructor(status) {
    super(
      'Notion read failed (' +
        status +
        '). Check the integration and page access.'
    );
    this.status = status;
  }
}

export function createNotionApi(
  token,
  { request = fetch, delay = wait, beforeRequest } = {}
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
      await beforeRequest?.();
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
      if (
        ![429, 500, 502, 503, 504, 529].includes(response.status) ||
        attempt === 4
      )
        throw new NotionReadError(response.status);
      const seconds = Number(
        response.headers.get('retry-after') ?? Math.min(30, 2 ** attempt)
      );
      assert(
        Number.isFinite(seconds) && seconds >= 0 && seconds <= 600,
        'Notion requested a long pause. Resume this plan later.'
      );
      await response.body?.cancel();
      await delay(Math.max(1, seconds) * 1000);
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
