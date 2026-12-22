import { expect, it, vi } from 'vitest';

import { parseNotionSourceUrl } from '@colanode/core';
const id = '123456781234123412341234567890ab';
it('normalizes supported URLs without fetching or keeping query/hash secrets', () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  for (const url of [
    `https://www.notion.so/日本語-${id}?v=${'a'.repeat(32)}#${'b'.repeat(32)}`,
    `https://notion.so/${id}`,
    `https://app.notion.com/p/12345678-1234-1234-1234-1234567890ab`,
    `https://team.notion.site/Title-${id}`,
    `https://www.notion.so/workspace-slug/日本語-${id}`,
  ])
    expect(parseNotionSourceUrl(url)?.id).toBe(id);
  expect(
    parseNotionSourceUrl(
      `https://notion.so/${id}?p=${'c'.repeat(32)}&secret=do-not-save`
    )?.id
  ).toBe('c'.repeat(32));
  expect(
    JSON.stringify(
      parseNotionSourceUrl(`https://notion.so/${id}?secret=do-not-save`)
    )
  ).not.toContain('do-not-save');
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockRestore();
});
it.each([
  `http://notion.so/${id}`,
  `https://notion.so:443/${id}`,
  `https://name@notion.so/${id}`,
  `https://notion.so.evil.test/${id}`,
  `https://notion.site/${id}`,
  `https://evil.test/${id}`,
  `https://app.notion.com/${id}`,
  `https://www.notion.so/no-id?v=${id}`,
  `https://notion.so/${id}?p=bad`,
  `https://notion.so/${id}?p=${id}&p=${id}`,
  `https://notion.so/${id}/extra`,
  `https://notion.so\\evil.test/${id}`,
  `https://notion.so/%ZZ-${id}`,
  `https://notion.so/%2e%2e/${id}`,
  `https://notion.so/workspace%2fTitle-${id}`,
  `https://notion.so/title%5c-${id}`,
  `https://notion.so/a/b/${id}`,
])('rejects malformed/provider-mismatched %s', (url) =>
  expect(parseNotionSourceUrl(url)).toBeNull()
);
