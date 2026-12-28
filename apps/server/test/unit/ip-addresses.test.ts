import { describe, expect, it } from 'vitest';

import {
  createMatcher,
  isWidened,
  normalizeAddress,
  parseRange,
} from '@colanode/server/lib/ip-restriction/addresses';

const named = (...ranges: string[]) =>
  ranges.map((cidr) => ({ name: '', cidr }));

describe('addresses of visitors', () => {
  it.each([
    ['192.0.2.1', '192.0.2.1'],
    ['::ffff:192.0.2.1', '192.0.2.1'],
    ['::FFFF:C000:0201', '192.0.2.1'],
    ['0:0:0:0:0:ffff:192.0.2.1', '192.0.2.1'],
    ['2001:0DB8:0:0::1', '2001:db8::1'],
    ['fe80::1%eth0', 'fe80::1'],
    ['192.0.2.1:443', null],
    ['192.0.2.1, 192.0.2.2', null],
    ['unknown', null],
    ['', null],
    [undefined, null],
  ])('reads %s as %s', (value, expected) => {
    expect(normalizeAddress(value)).toBe(expected);
  });

  it.each([
    ['192.0.2.77/24', '192.0.2.0/24'],
    ['192.0.2.7', '192.0.2.7'],
    ['192.0.2.7/32', '192.0.2.7'],
    ['198.51.100.130/25', '198.51.100.128/25'],
    ['::ffff:192.0.2.77/120', '192.0.2.0/24'],
    ['2001:db8:1:2:3::/33', '2001:db8::/33'],
    ['2001:DB8::1', '2001:db8::1'],
    ['0.0.0.0/0', undefined],
    ['::/0', undefined],
    ['::ffff:0.0.0.0/96', undefined],
    ['192.0.2.0/33', undefined],
    ['192.0.2.0/', undefined],
    ['192.0.2.0/24/8', undefined],
    ['192.0.2', undefined],
    ['office.example.com', undefined],
  ])('writes the range %s as %s', (value, expected) => {
    expect(parseRange(value)?.text).toBe(expected);
  });

  it('matches only what the ranges contain', () => {
    const matches = createMatcher(['192.0.2.77/25', '2001:db8::/32']);
    expect(matches('192.0.2.1')).toBe(true);
    expect(matches('192.0.2.128')).toBe(false);
    expect(matches('2001:db8:ffff::1')).toBe(true);
    expect(matches('2001:db9::1')).toBe(false);
    expect(matches(null)).toBe(false);
    expect(matches(normalizeAddress('::ffff:192.0.2.1'))).toBe(true);
    expect(createMatcher([])('192.0.2.1')).toBe(false);
  });

  it('knows whether a change can shut anyone out', () => {
    const office = named('192.0.2.0/24');
    expect(isWidened(office, named('192.0.2.0/24', '2001:db8::/32'))).toBe(
      true
    );
    expect(isWidened(office, named('192.0.0.0/16'))).toBe(true);
    expect(isWidened(office, named('192.0.2.0/25'))).toBe(false);
    expect(isWidened(office, named('198.51.100.0/24'))).toBe(false);
  });
});
