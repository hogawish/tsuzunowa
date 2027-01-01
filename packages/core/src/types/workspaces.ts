import { z } from 'zod/v4';

import { groupRoleSchema } from '@colanode/core/types/groups';

export enum WorkspaceStatus {
  Active = 1,
  Inactive = 2,
  Readonly = 3,
  /**
   * It is being moved in from a device. Only the one who moves it can get to
   * it, and nothing shows it.
   */
  Moving = 4,
}

/** The workspaces their members can work in. */
export const openWorkspaceStatuses = [
  WorkspaceStatus.Active,
  WorkspaceStatus.Moving,
];

export enum UserStatus {
  Active = 1,
  Removed = 2,
}

export const workspaceRoleSchema = z.enum([
  'owner',
  'admin',
  'collaborator',
  'guest',
  'none',
]);

export type WorkspaceRole = z.infer<typeof workspaceRoleSchema>;

export const workspaceKindSchema = z.enum(['personal', 'team']);
export type WorkspaceKind = z.infer<typeof workspaceKindSchema>;

export const workspaceCreateInputSchema = z.object({
  kind: workspaceKindSchema.optional(),
  name: z.string(),
  description: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
});

export type WorkspaceCreateInput = z.infer<typeof workspaceCreateInputSchema>;

export const workspaceUserOutputSchema = z.object({
  id: z.string(),
  accountId: z.string(),
  role: workspaceRoleSchema,
  /** Pages that reach down with a role of their own. Left out if none. */
  pageRoles: z.record(z.string(), groupRoleSchema).optional(),
  /** Name of the person who invited this user, unless they created it. */
  invitedBy: z.string().optional(),
});

export type WorkspaceUserOutput = z.infer<typeof workspaceUserOutputSchema>;

export const workspaceOutputSchema = z.object({
  id: z.string(),
  kind: workspaceKindSchema.optional(),
  name: z.string(),
  description: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
  user: workspaceUserOutputSchema,
  status: z.enum(WorkspaceStatus),
  maxFileSize: z.string().optional(),
});

export type WorkspaceOutput = z.infer<typeof workspaceOutputSchema>;

export const workspaceUpdateInputSchema = z.object({
  name: z.string(),
  description: z.string().nullable().optional(),
  avatar: z.string().nullable().optional(),
});

export type WorkspaceUpdateInput = z.infer<typeof workspaceUpdateInputSchema>;

export const spaceCreationPolicyInputSchema = z.strictObject({
  adminsOnly: z.boolean(),
});

export const spaceCreationPolicyOutputSchema =
  spaceCreationPolicyInputSchema.extend({
    serverPolicy: z.enum(['members', 'admins', 'allowlist']),
  });

export type SpaceCreationPolicyOutput = z.infer<
  typeof spaceCreationPolicyOutputSchema
>;

/**
 * `selected` allows administrators and the people chosen one by one. The
 * server's own policy applies on top of each of these.
 */
export const spaceCreationModeSchema = z.enum([
  'members',
  'selected',
  'admins',
]);
export type SpaceCreationMode = z.infer<typeof spaceCreationModeSchema>;

export const spaceCreationInputSchema = z.object({
  mode: spaceCreationModeSchema,
});

const spaceCreatorSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
});

export const spaceCreationOutputSchema = z.object({
  mode: spaceCreationModeSchema,
  serverPolicy: z.enum(['members', 'admins', 'allowlist']),
  people: z.array(
    spaceCreatorSchema.extend({
      /** They cannot sign in now. The permission waits for them. */
      suspended: z.boolean(),
      /** The server's own policy does not let them create spaces. */
      blockedByServer: z.boolean(),
    })
  ),
  /** Those who can still be chosen. */
  candidates: z.array(spaceCreatorSchema),
});
export type SpaceCreationOutput = z.infer<typeof spaceCreationOutputSchema>;

export const userCreateInputSchema = z.object({
  email: z.email(),
  role: workspaceRoleSchema,
});

export type UserCreateInput = z.infer<typeof userCreateInputSchema>;

export const usersCreateInputSchema = z.object({
  users: z.array(userCreateInputSchema),
});

export type UsersCreateInput = z.infer<typeof usersCreateInputSchema>;

export const userOutputSchema = z.object({
  id: z.string(),
  email: z.email(),
  name: z.string(),
  avatar: z.string().nullable().optional(),
  role: workspaceRoleSchema,
  customName: z.string().nullable().optional(),
  customAvatar: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string().nullable().optional(),
  revision: z.string(),
  status: z.enum(UserStatus),
});

export type UserOutput = z.infer<typeof userOutputSchema>;

export const userCreateErrorOutputSchema = z.object({
  email: z.email(),
  error: z.string(),
});

export type UserCreateErrorOutput = z.infer<typeof userCreateErrorOutputSchema>;

export const usersCreateOutputSchema = z.object({
  users: z.array(userOutputSchema),
  errors: z.array(userCreateErrorOutputSchema),
});

export type UsersCreateOutput = z.infer<typeof usersCreateOutputSchema>;

export const userRoleUpdateInputSchema = z.object({
  role: workspaceRoleSchema,
  /**
   * Used when a removed member comes back. Unless it is true, they return
   * without the Spaces, shared pages and groups they had before.
   */
  restoreAccess: z.boolean().optional(),
});

export type UserRoleUpdateInput = z.infer<typeof userRoleUpdateInputSchema>;

export const userStorageUpdateInputSchema = z.object({
  storageLimit: z.string(),
  maxFileSize: z.string(),
});

export type UserStorageUpdateInput = z.infer<
  typeof userStorageUpdateInputSchema
>;
