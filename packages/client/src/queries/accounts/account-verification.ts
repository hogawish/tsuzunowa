import { z } from 'zod/v4';

export const accountVerificationModeSchema = z.enum([
  'automatic',
  'email',
  'manual',
]);
export type AccountVerificationMode = z.infer<
  typeof accountVerificationModeSchema
>;

export const accountVerificationSettingsSchema = z.object({
  mode: accountVerificationModeSchema,
  version: z.number().int().nonnegative(),
  source: z.enum(['configuration', 'database']),
  emailAvailable: z.boolean(),
  history: z.array(
    z.object({
      version: z.number().int().positive(),
      previous_mode: accountVerificationModeSchema,
      new_mode: accountVerificationModeSchema,
      actor_account_id: z.string(),
      actor_name: z.string().nullable(),
      changed_at: z.iso.datetime(),
    })
  ),
  nextCursor: z.number().int().positive().nullable(),
});

export type AccountVerificationQueryInput = {
  type: 'account.verification-settings';
  accountId: string;
  before?: number;
};
export type AccountVerificationQueryOutput = z.infer<
  typeof accountVerificationSettingsSchema
>;

declare module '@colanode/client/queries' {
  interface QueryMap {
    'account.verification-settings': {
      input: AccountVerificationQueryInput;
      output: AccountVerificationQueryOutput;
    };
  }
}
