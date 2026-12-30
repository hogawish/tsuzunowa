import { isIP } from 'node:net';

import { z } from 'zod/v4';

import { resolveConfigReference } from './utils';

const isAddressOrRange = (value: string): boolean => {
  const [address, prefix, ...rest] = value.split('/');
  const version = isIP(address ?? '');
  if (version === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;

  // A zero prefix would trust every address, which is never what a list of
  // proxies means.
  const bits = Number(prefix);
  return (
    /^\d{1,3}$/.test(prefix) && bits > 0 && bits <= (version === 4 ? 32 : 128)
  );
};

/**
 * The reverse proxies whose forwarded client address is accepted, as IP
 * addresses or CIDR ranges. "direct" and an empty list accept none. When the setting is
 * left out, forwarded addresses are accepted from any peer.
 */
export const trustedProxiesConfigSchema = z
  .union([
    z.literal('direct').transform((): string[] => []),
    z.array(
      z.string().transform(resolveConfigReference).refine(isAddressOrRange, {
        error: 'Must be an IP address or a CIDR range such as 192.0.2.0/24.',
      })
    ),
  ])
  .optional();
