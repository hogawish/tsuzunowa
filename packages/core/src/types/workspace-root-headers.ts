import { z } from 'zod/v4';

export const workspaceRootHeaderIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,30}$/);
export const workspaceRootHeadersPageSize = 40;

const workspaceRootHeaderSchema = z.object({
  id: workspaceRootHeaderIdSchema,
  kind: z.enum(['space', 'chat']),
  name: z.string().nullable(),
});

export const workspaceRootHeadersSchema = z.object({
  items: z.array(workspaceRootHeaderSchema).max(workspaceRootHeadersPageSize),
  nextCursor: workspaceRootHeaderIdSchema.nullable(),
});

export type WorkspaceRootHeader = z.infer<typeof workspaceRootHeaderSchema>;
export type WorkspaceRootHeaders = z.infer<typeof workspaceRootHeadersSchema>;
