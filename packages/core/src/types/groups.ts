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
  }[];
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
      previewToken: z.string().min(1).max(256).optional(),
    })
    .strict()
    .refine(
      (input) =>
        (input.role !== undefined) !==
        (input.includeFolderDescendants !== undefined),
      'Change the role or the folder scope separately.'
    ),
  z
    .object({ action: z.literal('grant.remove'), groupId: id, targetId: id })
    .strict(),
]);
export type GroupAction = z.infer<typeof groupActionSchema>;
