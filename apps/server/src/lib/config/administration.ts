import { z } from 'zod/v4';

export const accountIdSchema = z
  .string()
  .regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}ac$/, {
    error: 'Expected a Tsuzunowa account ID.',
  });

export const administrationConfigSchema = z
  .object({
    operatorAccountIds: z.array(accountIdSchema).default([]),
    // How long to keep the record of access changes. The database refuses to
    // delete entries of the last 30 days.
    accessHistoryRetentionDays: z.number().int().min(31).max(3650).default(400),
  })
  .prefault({});
