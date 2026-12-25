import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isValidUrl, readOpenableUrl } from '@colanode/core';
import { openExternalUrl } from '@colanode/ui/lib/external-url';

const opened = [
  ['http://example.com/a', 'http://example.com/a'],
  ['https://example.com/a?b=1#c', 'https://example.com/a?b=1#c'],
  ['HTTPS://Example.com', 'https://example.com/'],
  ['  https://example.com/a\n', 'https://example.com/a'],
  [
    'https://example.com/日本語',
    'https://example.com/%E6%97%A5%E6%9C%AC%E8%AA%9E',
  ],
  ['mailto:person@example.com', 'mailto:person@example.com'],
  ['tel:+81-3-0000-0000', 'tel:+81-3-0000-0000'],
] as const;

const kept = [
  'file://server/share/a.txt',
  'FILE://server/share/a.txt',
  ' \u0001file://server/share/a.txt',
  'fi\nle://server/share/a.txt',
  'fi\tle://server/share/a.txt',
  'data:text/plain,a',
  'blob:https://example.com/a',
  'about:blank',
  'ftp://example.com/a',
  'C:\\share\\a.txt',
  '\\\\server\\share\\a.txt',
  'example.com',
  '/a',
  'https://',
  ' ',
  '',
];

const open = vi.fn();
beforeEach(() => {
  vi.stubGlobal('open', open);
});
afterEach(() => {
  open.mockClear();
  vi.unstubAllGlobals();
});

describe('opening an address', () => {
  it.each(opened)('opens %j apart from this tab', (value, address) => {
    expect(isValidUrl(value)).toBe(true);
    openExternalUrl(value);
    expect(open).toHaveBeenCalledExactlyOnceWith(
      address,
      '_blank',
      'noopener,noreferrer'
    );
  });

  it.each(kept)('does not open %j', (value) => {
    expect(isValidUrl(value)).toBe(false);
    openExternalUrl(value);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 1, {}, ['https://example.com']])(
    'accepts %j without failing',
    (value) => expect(readOpenableUrl(value)).toBeNull()
  );
});
