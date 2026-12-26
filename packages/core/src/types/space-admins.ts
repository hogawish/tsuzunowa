import { z } from 'zod/v4';

export const becomeSpaceAdminReasonLimit = 500;

/** A workspace owner has to say why they make themselves administrator. */
export const becomeSpaceAdminInputSchema = z.object({
  reason: z.string().trim().min(1).max(becomeSpaceAdminReasonLimit),
});
export type BecomeSpaceAdminInput = z.infer<typeof becomeSpaceAdminInputSchema>;

/**
 * An owner who made themselves administrator of a space, or a later change to
 * that person's access to it. Only the former has a reason.
 */
export type SpaceAdminRecord = {
  id: string;
  occurredAt: string;
  person: string;
  changedBy: string | null;
  before: string | null;
  after: string | null;
  reason: string | null;
};
