import { z } from 'zod/v4';

export enum AccountStatus {
  Pending = 0,
  Active = 1,
  Unverified = 2,
  Suspended = 3,
}

export const accountOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.email(),
  avatar: z.string().optional().nullable(),
});

export type AccountOutput = z.infer<typeof accountOutputSchema>;

export const accountUpdateInputSchema = z.object({
  name: z.string(),
  avatar: z.string().nullable().optional(),
});

export type AccountUpdateInput = z.infer<typeof accountUpdateInputSchema>;

export const accountUpdateOutputSchema = z.object({
  id: z.string(),
  name: z.string(),
  avatar: z.string().nullable().optional(),
});

export type AccountUpdateOutput = z.infer<typeof accountUpdateOutputSchema>;

export const accountPasswordChangeInputSchema = z.object({
  currentPassword: z.string().min(1, 'Enter your current password.'),
  newPassword: z
    .string()
    .min(8, 'Use at least 8 characters for the new password.')
    .regex(/[A-Z]/, 'Include an uppercase letter in the new password.')
    .regex(/[a-z]/, 'Include a lowercase letter in the new password.')
    .regex(/[^A-Za-z0-9]/, 'Include a special character in the new password.'),
});

export type AccountPasswordChangeInput = z.infer<
  typeof accountPasswordChangeInputSchema
>;
