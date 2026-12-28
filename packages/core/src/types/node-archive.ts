import { z } from 'zod/v4';

/** What can be archived, together with all it holds. */
export const archivableTypes = ['space', 'page', 'folder', 'database'] as const;

export const nodeArchiveInputSchema = z.strictObject({
  nodeId: z.string().regex(/^[a-z0-9]{28}$/),
  archived: z.boolean(),
});
export type NodeArchiveInput = z.infer<typeof nodeArchiveInputSchema>;

export const nodeArchivePreviewSchema = z.object({
  /** How much is inside it. The item itself is not counted. */
  itemCount: z.number(),
});
export type NodeArchivePreview = z.infer<typeof nodeArchivePreviewSchema>;

export const nodeArchiveResultSchema = z.object({
  status: z.enum(['applied', 'unchanged']),
});
export type NodeArchiveResult = z.infer<typeof nodeArchiveResultSchema>;
