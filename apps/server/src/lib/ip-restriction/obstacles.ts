import fs from 'node:fs';
import os from 'node:os';

import type { FastifyRequest } from 'fastify';

import type { IpRange, IpRestrictionObstacle } from '@colanode/core';
import { config } from '@colanode/server/lib/config';
import {
  createMatcher,
  normalizeAddress,
  overlap,
  parseRange,
  parseRanges,
} from '@colanode/server/lib/ip-restriction/addresses';

const FORWARDING_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'cf-connecting-ip',
  'x-real-ip',
];

export const isForwarded = (request: FastifyRequest): boolean =>
  FORWARDING_HEADERS.some((header) => request.headers[header] !== undefined);

const readText = (path: string): string => {
  try {
    return fs.readFileSync(path, 'utf-8');
  } catch {
    return '';
  }
};

/** Whether this server has a network of its own inside a container. */
const isInContainerNetwork = (): boolean => {
  const inContainer =
    fs.existsSync('/.dockerenv') ||
    fs.existsSync('/run/.containerenv') ||
    process.env.KUBERNETES_SERVICE_HOST !== undefined;
  // A container on the host's network sees the host's own bridges.
  return (
    inContainer && !/^\s*(docker|br-|veth|cni)/m.test(readText('/proc/net/dev'))
  );
};

/**
 * The addresses that container networks put in place of a visitor's, for
 * example for IPv6 visitors of a container that has only IPv4. Everyone behind
 * one of them looks the same, so none of them says who is asking.
 */
export const listContainerGateways = (): string[] => {
  if (!isInContainerNetwork()) return [];
  const gateways = new Set<string>();
  for (const line of readText('/proc/net/route').split('\n').slice(1)) {
    const gateway = line.trim().split(/\s+/)[2];
    if (gateway && /^[0-9A-F]{8}$/i.test(gateway) && !/^0+$/.test(gateway))
      gateways.add([...Buffer.from(gateway, 'hex')].reverse().join('.'));
  }
  // The server can be on several networks and only one has the default route.
  // Docker gives the first address of each network to its gateway.
  for (const addresses of Object.values(os.networkInterfaces()))
    for (const { cidr, internal, address } of addresses ?? []) {
      const network = !internal && cidr ? parseRange(cidr) : null;
      if (!network || address.startsWith('fe80')) continue;
      const base = network.text.split('/')[0]!;
      const first = normalizeAddress(
        network.family === 4
          ? base.replace(/\d+$/, (last) => String(Number(last) + 1))
          : base.replace(/::$/, '::1')
      );
      if (first && first !== normalizeAddress(address)) gateways.add(first);
    }
  return [...gateways];
};

/** Why the address of this request cannot be relied on, if so. */
export const findObstacle = (
  request: FastifyRequest,
  gateways = listContainerGateways()
): IpRestrictionObstacle | null => {
  if (!config.trustedProxies)
    return { code: 'proxies-not-configured', address: null };

  const isProxy = createMatcher(config.trustedProxies);
  const peer = normalizeAddress(request.raw.socket.remoteAddress);
  if (!isProxy(peer) && isForwarded(request))
    return { code: 'unlisted-proxy', address: peer };

  const address = normalizeAddress(request.client.ip);
  if (!address) return { code: 'unreadable-address', address: null };
  if (isProxy(address) || gateways.includes(address))
    return { code: 'hidden-address', address };
  return null;
};

/** What is wrong with these ranges, or the same ranges in their usual form. */
export const checkRanges = (
  ranges: readonly IpRange[],
  gateways = listContainerGateways()
): { problem: string } | { ranges: IpRange[] } => {
  const proxies = parseRanges(config.trustedProxies ?? []);
  const checked = new Map<string, IpRange>();
  for (const { name, cidr } of ranges) {
    const range = parseRange(cidr);
    if (!range)
      return {
        problem: `"${cidr}" is not an address or a range such as 192.0.2.0/24.`,
      };
    const proxy = proxies.find((candidate) => overlap(candidate, range));
    if (proxy)
      return {
        problem: `"${cidr}" includes the reverse proxy ${proxy.text}. Everyone whose address is hidden behind it would get in. Use a range without it.`,
      };
    const gateway = parseRanges(gateways).find((item) => overlap(item, range));
    if (gateway)
      return {
        problem: `"${cidr}" includes ${gateway.text}, the address of this server's own container network. Everyone whose address is hidden behind it would get in. Use a range without it.`,
      };
    if (checked.has(range.text))
      return { problem: `"${range.text}" is listed twice.` };
    checked.set(range.text, { name, cidr: range.text });
  }
  return { ranges: [...checked.values()] };
};
