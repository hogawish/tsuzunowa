import { z } from 'zod/v4';

export const groupRoleSchema = z.enum(['viewer', 'editor']);
export type GroupRole = z.infer<typeof groupRoleSchema>;
export type GroupRoles = Record<string, GroupRole>;
export type GroupAccessSource = {
  groupId: string;
  name: string;
  role: GroupRole;
};

export type WorkspaceGroup = {
  id: string;
  name: string;
  description: string;
  members: { userId: string; name: string }[];
};

export type GroupTarget = {
  groups: { id: string; name: string }[];
  grants: {
    groupId: string;
    name: string;
    role: GroupRole;
    includeFolderDescendants?: boolean;
    includeEverything?: boolean;
    partialSync?: boolean;
    /** Everybody in the group can see the space of this page. */
    seesSpace?: boolean;
  }[];
  /** Left out by a server whose shares cannot reach everything below. */
  offersEverything?: boolean;
};

const id = z.string().min(1).max(30);
const details = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).default(''),
};
export const groupActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create'), ...details }).strict(),
  z.object({ action: z.literal('update'), groupId: id, ...details }).strict(),
  z.object({ action: z.literal('delete'), groupId: id }).strict(),
  z
    .object({ action: z.literal('member.add'), groupId: id, targetUserId: id })
    .strict(),
  z
    .object({
      action: z.literal('member.remove'),
      groupId: id,
      targetUserId: id,
    })
    .strict(),
  z
    .object({
      action: z.literal('grant.set'),
      groupId: id,
      targetId: id,
      role: groupRoleSchema.optional(),
      includeFolderDescendants: z.boolean().optional(),
      /** With a role it is for a new grant, and applies as far as it can. */
      includeEverything: z.boolean().optional(),
      confirmPartialSync: groupRoleSchema.optional(),
      previewToken: z.string().min(1).max(256).optional(),
    })
    .strict()
    .refine(
      (input) =>
        input.includeFolderDescendants !== undefined
          ? input.role === undefined && input.includeEverything === undefined
          : input.role !== undefined || input.includeEverything !== undefined,
      'Change the role or the folder scope separately.'
    )
    .refine(
      (input) =>
        input.confirmPartialSync === undefined ||
        (input.includeEverything === true &&
          input.role === undefined &&
          input.includeFolderDescendants === undefined),
      'Confirm the current group role separately.'
    ),
  z
    .object({ action: z.literal('grant.remove'), groupId: id, targetId: id })
    .strict(),
]);
export type GroupAction = z.infer<typeof groupActionSchema>;
