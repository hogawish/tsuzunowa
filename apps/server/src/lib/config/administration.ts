import { z } from 'zod/v4';

export const accountIdSchema = z
  .string()
  .regex(/^[0-7][0-9a-hjkmnp-tv-z]{25}ac$/, {
    error: 'Expected a Tsuzunowa account ID.',
  });

export const administrationConfigSchema = z
  .object({
    // Emergency exit: turns the IP restriction off whatever its screen says.
    ipRestriction: z
      .literal('off', {
        error: 'Can only be "off". Remove it to use the setting on the screen.',
      })
      .optional(),
    // Operators beside those the server stores. Works as an emergency exit.
    operatorAccountIds: z.array(accountIdSchema).default([]),
    // Whether an empty server waits for the person who opens the link in its
    // log. Without this, TSUZUNOWA_SETUP_LINK decides, and it is off by default.
    setupLink: z.boolean().optional(),
    // How long to keep the record of access changes. The database refuses to
    // delete entries of the last 30 days.
    accessHistoryRetentionDays: z.number().int().min(31).max(3650).default(400),
  })
  .prefault({});
