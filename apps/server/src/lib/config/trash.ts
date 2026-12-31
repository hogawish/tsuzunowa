import { z } from 'zod/v4';

export const trashConfigSchema = z
  .object({
    /**
     * How long something deleted can be restored. With 0 it is deleted forever
     * at once. A change also applies to what is in the trash already.
     */
    days: z.coerce.number().int().min(0).max(3650).default(30),
  })
  .prefault({});
