import { z } from 'zod/v4';

export const workspaceConfigSchema = z
  .object({
    maxFileSize: z.string().optional(),
    creation: z.enum(['all', 'allowlist']).default('all'),
    allowedCreatorAccountIds: z
      .array(
        z.string().regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}ac$/, {
          error: 'Expected a Tsuzunowa account ID.',
        })
      )
      .default([]),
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
