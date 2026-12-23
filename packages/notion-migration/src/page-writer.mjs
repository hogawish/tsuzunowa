// SPDX-License-Identifier: Apache-2.0
import { rateAdvice, NotionRateError } from './notion-api.mjs';

export class NotionWriteError extends Error {
  constructor(status, uncertain) {
    super(uncertain ? 'notion-write-outcome-unknown' : 'notion-write-rejected');
    this.status = status;
    this.uncertain = uncertain;
  }
}
/** Deliberately separate from the read API. Never retry a mutating request. */
export function createNotionPageWriter(
  token,
  { request = fetch, beforeRequest, onRateLimit } = {}
) {
  return {
    async write(path, body) {
      if (!/^\/blocks\/[0-9a-f-]{32,36}(?:\/children)?$/i.test(path))
        throw Error('invalid-write-path');
      await beforeRequest?.(path);
      let response;
      try {
        response = await request('https://api.notion.com/v1' + path, {
          method: 'PATCH',
          redirect: 'error',
          signal: AbortSignal.timeout(30000),
          headers: {
            Authorization: 'Bearer ' + token,
            'Notion-Version': '2026-12-01',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        });
      } catch {
        throw new NotionWriteError(0, true);
      }
      if ([429, 529].includes(response.status)) {
        const advice = await rateAdvice(response, 0);
        await onRateLimit?.(advice, path);
        if (response.status === 529) throw new NotionWriteError(529, true);
        throw new NotionRateError(advice.blocked, advice.retryAt, advice.scope);
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new NotionWriteError(response.status, response.status >= 500);
      }
      return response.json().catch(() => {
        throw new NotionWriteError(response.status, true);
      });
    },
  };
}
