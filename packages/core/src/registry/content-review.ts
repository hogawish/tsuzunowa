import { z } from 'zod/v4';

export const contentReviewActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('submit'), targetSpaceId: z.string() }),
  z.object({
    action: z.enum(['approve', 'request_changes', 'publish']),
    reviewId: z.string(),
    comment: z.string().max(2000).optional(),
  }),
]);
export type ContentReviewAction = z.infer<typeof contentReviewActionSchema>;
export type ContentReviewStatus =
  | 'in_review'
  | 'changes_requested'
  | 'approved'
  | 'published';
export interface ContentReviewItem {
  id: string;
  version: number;
  status: ContentReviewStatus;
  name: string;
  preview: string;
  /** Null, like the name, when this person cannot open the destination. */
  targetSpaceId: string | null;
  targetSpaceName: string | null;
  /** Whether this person can edit the destination. Older servers leave it out. */
  canPublish?: boolean;
  submittedBy: string;
  submittedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  comment: string;
  /** Also null when it was published where this person cannot open it. */
  publishedNodeId: string | null;
}
export interface ContentReviewResponse {
  reviews: ContentReviewItem[];
  canApprove: boolean;
}
