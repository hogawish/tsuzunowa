import { z } from 'zod/v4';

export const usageConfigSchema = z
  .object({
    /** Share of a limit, or of a disk, at which the page shows a warning. */
    warnPercent: z.number().min(1).max(100).default(80),
    criticalPercent: z.number().min(1).max(100).default(95),
    /** Limits in GB for what this Tsuzunowa stores. */
    attachmentLimitGb: z.number().positive().optional(),
    databaseLimitGb: z.number().positive().optional(),
  })
  .refine((usage) => usage.warnPercent <= usage.criticalPercent, {
    error: 'usage.warnPercent must not exceed usage.criticalPercent',
  })
  .prefault({});
