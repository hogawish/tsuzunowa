import { z } from 'zod/v4';

export const chatConfigSchema = z
  .object({ enabled: z.boolean().default(true) })
  .prefault({});
