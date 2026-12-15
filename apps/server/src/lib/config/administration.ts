import { z } from 'zod/v4';

export const accountIdSchema = z
  .string()
  .regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}ac$/, {
    error: 'Expected a Tsuzunowa account ID.',
  });

export const administrationConfigSchema = z
  .object({ operatorAccountIds: z.array(accountIdSchema).default([]) })
  .prefault({});
