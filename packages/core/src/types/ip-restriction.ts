import { z } from 'zod/v4';

import {
  accountProofSchema,
  accountVerificationSchema,
} from '@colanode/core/types/sign-in-provider';

export const ipRangeSchema = z.object({
  name: z.string().trim().max(100),
  /** One address, or a range such as 192.0.2.0/24. */
  cidr: z.string().trim().min(1).max(64),
});
export type IpRange = z.infer<typeof ipRangeSchema>;

export const ipRangesSchema = z.array(ipRangeSchema).max(200);

const ipRestrictionStateSchema = z.object({
  enabled: z.boolean(),
  ranges: ipRangesSchema,
});
export type IpRestrictionState = z.infer<typeof ipRestrictionStateSchema>;

/** Why the server cannot tell visitors apart well enough to restrict them. */
export const ipRestrictionObstacleSchema = z.object({
  code: z.enum([
    'proxies-not-configured',
    'unlisted-proxy',
    'hidden-address',
    'unreadable-address',
  ]),
  address: z.string().nullable(),
});
export type IpRestrictionObstacle = z.infer<typeof ipRestrictionObstacleSchema>;

export const ipRestrictionActions = [
  'changed',
  'confirmed',
  'expired',
  'undone',
  'suspended',
  'resumed',
] as const;
export type IpRestrictionAction = (typeof ipRestrictionActions)[number];

export const ipRestrictionSettingsSchema = ipRestrictionStateSchema.extend({
  version: z.number().int().nonnegative(),
  /** Without a confirmation by then, `previous` applies again. */
  confirmBy: z.iso.datetime().nullable(),
  /** Time left as the server measures it, for devices with a wrong clock. */
  confirmInMs: z.number().nullable(),
  previous: ipRestrictionStateSchema.nullable(),
  /** The server's configuration file turns the restriction off. */
  suspended: z.boolean(),
  /** The reader's own address as the server sees it. */
  address: z.string().nullable(),
  obstacle: ipRestrictionObstacleSchema.nullable(),
  /** Everyone who used the server lately seems to have the same address. */
  sharedAddress: z.string().nullable(),
  /** How the reader can prove who they are before saving. */
  verification: accountVerificationSchema,
  /** Servers of a cluster that do not apply this version yet. */
  waitingServers: z.number().int().nonnegative(),
  history: z.array(
    z.object({
      sequence: z.number().int(),
      action: z.enum(ipRestrictionActions),
      actorId: z.string().nullable(),
      actorName: z.string().nullable(),
      previous: ipRestrictionStateSchema,
      next: ipRestrictionStateSchema,
      changedAt: z.iso.datetime(),
    })
  ),
  nextCursor: z.number().int().nullable(),
});
export type IpRestrictionSettings = z.infer<typeof ipRestrictionSettingsSchema>;

export const ipRestrictionPreviewInputSchema = z.strictObject({
  ranges: ipRangesSchema,
});

export const ipRestrictionPreviewSchema = z.object({
  address: z.string().nullable(),
  includesYou: z.boolean(),
  /** What has to change before these ranges can be saved. */
  problem: z.string().nullable(),
  days: z.number().int(),
  people: z.number().int(),
  devices: z.number().int(),
  /** The most recently used ones. `devices` counts all of them. */
  blockedDevices: z.array(
    z.object({
      accountId: z.string(),
      name: z.string(),
      email: z.string(),
      platform: z.string().nullable(),
      address: z.string().nullable(),
      lastUsedAt: z.iso.datetime(),
    })
  ),
  blockedKeys: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(['agent', 'management']),
      name: z.string(),
      owner: z.string(),
      address: z.string(),
      lastUsedAt: z.iso.datetime(),
    })
  ),
  /** Keys in use whose address has not been recorded yet. */
  unknownKeys: z.number().int(),
});
export type IpRestrictionPreview = z.infer<typeof ipRestrictionPreviewSchema>;

export const ipRestrictionChangeInputSchema = z.strictObject({
  enabled: z.boolean(),
  ranges: ipRangesSchema,
  expectedVersion: z.number().int().nonnegative(),
  ...accountProofSchema.shape,
});
export type IpRestrictionChangeInput = z.infer<
  typeof ipRestrictionChangeInputSchema
>;

export const ipRestrictionVersionInputSchema = z.strictObject({
  expectedVersion: z.number().int().nonnegative(),
});

export const ipRestrictionResultSchema = z.object({
  version: z.number().int(),
  confirmBy: z.iso.datetime().nullable(),
});
export type IpRestrictionResult = z.infer<typeof ipRestrictionResultSchema>;
