import { z } from 'zod/v4';

import { workspaceOutputSchema } from './workspaces';

const size = z.int().nonnegative();
const key = z.string().trim().min(1).max(100);

/**
 * Whether an account may move in a workspace that is on a device. `ask` means
 * that an administrator approves it first.
 */
export const workspaceMovePermissionSchema = z.enum(['free', 'ask', 'no']);
export type WorkspaceMovePermission = z.infer<
  typeof workspaceMovePermissionSchema
>;

export const workspaceMoveStartSchema = z.strictObject({
  /** The number of this move on the device. Asking again starts no second. */
  moveId: key,
  /** The workspace on the device. */
  sourceId: key,
  name: z.string().trim().min(1).max(1000),
  /** The approval, where one is needed. */
  requestId: z.uuid().optional(),
  items: size,
  bytes: size,
  /** It was started before, so it is not made anew if it is gone. */
  resume: z.boolean().optional(),
});
export type WorkspaceMoveStart = z.infer<typeof workspaceMoveStartSchema>;

export const workspaceMoveParamsSchema = z.object({ moveId: key });

export const workspaceMoveOutputSchema = z.object({
  workspace: workspaceOutputSchema,
});
