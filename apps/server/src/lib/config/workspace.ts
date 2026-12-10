import { z } from 'zod/v4';

import { workspaceReadModeSchema } from '@colanode/core';

export const workspaceConfigSchema = z
  .object({
    maxFileSize: z.string().optional(),
    readMode: workspaceReadModeSchema.optional(),
  })
  .prefault({});

export type WorkspaceConfig = z.infer<typeof workspaceConfigSchema>;
