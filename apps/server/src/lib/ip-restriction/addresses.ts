import { BlockList, isIP, SocketAddress } from 'node:net';

import type { IpRange } from '@colanode/core';

type Family = 4 | 6;

/** An IP address as text that is the same however it was written. */
export const normalizeAddress = (
  value: string | null | undefined
): string | null => {
  // A link-local address can carry the name of the network interface.
  const text = (value ?? '').trim().replace(/%.*$/, '');
  const version = isIP(text);
  if (version === 0) return null;
  if (version === 4) return text;
  const { address } = new SocketAddress({ address: text, family: 'ipv6' });
  // Servers that listen on IPv6 report IPv4 visitors this way.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  return mapped ? mapped[1]! : address;
};

const toBytes = (address: string): number[] => {
  if (isIP(address) === 4) return address.split('.').map(Number);
  const parse = (part: string) =>
    part
      ? part.split(':').flatMap((group) => {
          if (group.includes('.')) return group.split('.').map(Number);
          const number = parseInt(group, 16);
          return [number >> 8, number & 255];
        })
      : [];
  const [head = '', tail] = address.split('::');
  const start = parse(head);
  const end = parse(tail ?? '');
  return [...start, ...Array(16 - start.length - end.length).fill(0), ...end];
};

const fromBytes = (bytes: number[]): string => {
  if (bytes.length === 4) return bytes.join('.');
  const groups = Array.from({ length: 8 }, (_, index) =>
    ((bytes[index * 2]! << 8) | bytes[index * 2 + 1]!).toString(16)
  );
  return new SocketAddress({ address: groups.join(':'), family: 'ipv6' })
    .address;
};

export type ParsedRange = {
  family: Family;
  bytes: number[];
  prefix: number;
  /** Without the bits after the prefix, and without a prefix for one address. */
  text: string;
};

/** Null when the text is not an address or range, or covers every address. */
export const parseRange = (value: string): ParsedRange | null => {
  const [written, writtenPrefix, ...rest] = value.trim().split('/');
  const address = normalizeAddress(written);
  if (!address || rest.length > 0) return null;
  if (writtenPrefix !== undefined && !/^\d{1,3}$/.test(writtenPrefix))
    return null;

  const family = isIP(address) as Family;
  const bits = family === 4 ? 32 : 128;
  // The prefix of an IPv4 range written as IPv6 counts from the IPv6 start.
  const offset = family === 4 && isIP(written!.trim()) === 6 ? 96 : 0;
  const prefix =
    writtenPrefix === undefined ? bits : Number(writtenPrefix) - offset;
  if (prefix < 1 || prefix > bits) return null;

  const bytes = toBytes(address).map((byte, index) => {
    const kept = Math.min(Math.max(prefix - index * 8, 0), 8);
    return byte & (0xff << (8 - kept)) & 0xff;
  });
  const network = fromBytes(bytes);
  return {
    family,
    bytes,
    prefix,
    text: prefix === bits ? network : `${network}/${prefix}`,
  };
};

const contains = (outer: ParsedRange, inner: ParsedRange): boolean => {
  if (outer.family !== inner.family || outer.prefix > inner.prefix)
    return false;
  return outer.bytes.every((byte, index) => {
    const kept = Math.min(Math.max(outer.prefix - index * 8, 0), 8);
    return byte === (inner.bytes[index]! & (0xff << (8 - kept)) & 0xff);
  });
};

/** Two ranges either lie apart or one contains the other. */
export const overlap = (a: ParsedRange, b: ParsedRange): boolean =>
  contains(a, b) || contains(b, a);

export const parseRanges = (values: readonly string[]): ParsedRange[] =>
  values.flatMap((value) => parseRange(value) ?? []);

/** Whether every address of `before` is also in `after`. */
export const isWidened = (
  before: readonly IpRange[],
  after: readonly IpRange[]
): boolean => {
  const next = parseRanges(after.map((range) => range.cidr));
  return parseRanges(before.map((range) => range.cidr)).every((range) =>
    next.some((candidate) => contains(candidate, range))
  );
};

export type AddressMatcher = (address: string | null) => boolean;

/** Expects addresses from `normalizeAddress`. An unreadable one never matches. */
export const createMatcher = (values: readonly string[]): AddressMatcher => {
  const list = new BlockList();
  for (const { family, bytes, prefix } of parseRanges(values))
    list.addSubnet(fromBytes(bytes), prefix, family === 4 ? 'ipv4' : 'ipv6');
  return (address) => {
    const version = address ? isIP(address) : 0;
    return (
      version !== 0 && list.check(address!, version === 4 ? 'ipv4' : 'ipv6')
    );
  };
};
