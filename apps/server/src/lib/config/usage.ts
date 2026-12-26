import { z } from 'zod/v4';

import { cloudPlanSchema } from '@colanode/core';
import defaultPlans from '@colanode/server/lib/usage/cloud-prices.json';

export const usageConfigSchema = z
  .object({
    /** Share of a limit at which the usage page shows a warning. */
    warnPercent: z.number().min(1).max(100).default(80),
    criticalPercent: z.number().min(1).max(100).default(95),
    /** Budgets in GB. The disk that holds local attachments is always checked. */
    attachmentLimitGb: z.number().positive().optional(),
    databaseLimitGb: z.number().positive().optional(),
    /** Replaces the whole built-in table of cloud list prices. */
    cloudPlans: z.array(cloudPlanSchema).prefault(defaultPlans),
  })
  .refine((usage) => usage.warnPercent <= usage.criticalPercent, {
    error: 'usage.warnPercent must not exceed usage.criticalPercent',
  })
  .prefault({});
