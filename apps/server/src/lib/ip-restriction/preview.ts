import { sql } from 'kysely';

import type { IpRange, IpRestrictionPreview } from '@colanode/core';
import { database } from '@colanode/server/data/database';
import {
  createMatcher,
  normalizeAddress,
} from '@colanode/server/lib/ip-restriction/addresses';

const RECENT_DAYS = 30;
const MAX_LISTED = 200;

const recently = sql<Date>`now() - ${sql.lit(RECENT_DAYS)} * interval '1 day'`;
const lastUsed = sql<Date>`coalesce(devices.synced_at, devices.created_at)`;

const readRecentKeys = async (
  table: 'agent_keys' | 'agent_management_keys'
) => {
  const keys = await database
    .selectFrom(table)
    .innerJoin('accounts', 'accounts.id', `${table}.account_id`)
    .select([
      `${table}.id`,
      `${table}.name`,
      'accounts.name as owner',
      `${table}.last_used_at`,
      `${table}.last_used_ip`,
    ])
    .where(`${table}.revoked_at`, 'is', null)
    .where(`${table}.expires_at`, '>', sql<Date>`now()`)
    .where(`${table}.last_used_at`, '>', recently)
    .orderBy(`${table}.last_used_at`, 'desc')
    .execute();
  return keys.map((key) => ({
    ...key,
    kind: table === 'agent_keys' ? ('agent' as const) : ('management' as const),
  }));
};

/** Who and what used the server lately and could not with these ranges. */
export const previewIpRestriction = async (
  ranges: readonly IpRange[]
): Promise<
  Pick<
    IpRestrictionPreview,
    | 'days'
    | 'people'
    | 'devices'
    | 'blockedDevices'
    | 'blockedKeys'
    | 'unknownKeys'
  >
> => {
  const matches = createMatcher(ranges.map((range) => range.cidr));
  const devices = await database
    .selectFrom('devices')
    .innerJoin('accounts', 'accounts.id', 'devices.account_id')
    .select([
      'devices.account_id',
      'accounts.name',
      'accounts.email',
      'devices.platform',
      'devices.ip',
      lastUsed.as('last_used_at'),
    ])
    .where(lastUsed, '>', recently)
    .orderBy(lastUsed, 'desc')
    .execute();
  const blocked = devices.filter(
    (device) => !matches(normalizeAddress(device.ip))
  );
  const keys = [
    ...(await readRecentKeys('agent_keys')),
    ...(await readRecentKeys('agent_management_keys')),
  ];
  return {
    days: RECENT_DAYS,
    people: new Set(blocked.map((device) => device.account_id)).size,
    devices: blocked.length,
    blockedDevices: blocked.slice(0, MAX_LISTED).map((device) => ({
      accountId: device.account_id,
      name: device.name,
      email: device.email,
      platform: device.platform,
      address: normalizeAddress(device.ip) ?? device.ip,
      lastUsedAt: device.last_used_at.toISOString(),
    })),
    blockedKeys: keys.flatMap((key) =>
      key.last_used_ip && !matches(key.last_used_ip)
        ? {
            id: key.id,
            kind: key.kind,
            name: key.name,
            owner: key.owner,
            address: key.last_used_ip,
            lastUsedAt: key.last_used_at!.toISOString(),
          }
        : []
    ),
    unknownKeys: keys.filter((key) => !key.last_used_ip).length,
  };
};

/**
 * The one address that several people seem to share, if everybody does. It may
 * be an office, or a proxy that hides where people are.
 */
export const findSharedAddress = async (): Promise<string | null> => {
  const row = await database
    .selectFrom('devices')
    .select([
      sql<string | null>`min(ip)`.as('ip'),
      sql<number>`count(distinct ip)::int`.as('addresses'),
      sql<number>`count(distinct account_id)::int`.as('people'),
    ])
    .where(lastUsed, '>', recently)
    .executeTakeFirstOrThrow();
  return row.addresses === 1 && row.people > 1 ? row.ip : null;
};
