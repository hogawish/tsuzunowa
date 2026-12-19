import { z } from 'zod/v4';

import { accountIdSchema } from './administration';

const storageBytes = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/)
  .pipe(
    z.string().refine((size) => BigInt(size) <= 9_223_372_036_854_775_807n)
  );

export const workspaceConfigSchema = z
  .object({
    maxFileSize: z.string().optional(),
    creation: z.enum(['all', 'allowlist', 'managed']).default('all'),
    allowedCreatorAccountIds: z.array(accountIdSchema).default([]),
    personal: z
      .object({
        maxPerAccount: z.int().nonnegative(),
        invitations: z.boolean().default(true),
        maxFileSize: storageBytes.optional(),
        maxStorageBytes: storageBytes.optional(),
      })
      .optional(),
    spaceCreation: z
      .enum(['members', 'admins', 'allowlist'])
      .default('members'),
    allowedSpaceCreatorUserIds: z
      .array(
        z.string().regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}us$/, {
          error: 'Expected a Tsuzunowa Workspace user ID.',
        })
      )
      .default([]),
  })
  .prefault({});

export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;

export const effectiveWorkspaceFileSizeLimit = (
  workspaceLimit?: string | null,
  personalLimit?: string
): string | undefined => {
  if (workspaceLimit == null) return personalLimit;
  if (personalLimit === undefined) return workspaceLimit;
  return BigInt(workspaceLimit) <= BigInt(personalLimit)
    ? workspaceLimit
    : personalLimit;
};
