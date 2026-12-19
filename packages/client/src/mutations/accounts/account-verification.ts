import { z } from 'zod/v4';
import {
  accountVerificationModeSchema,
  type AccountVerificationMode,
} from '@colanode/client/queries';

export const accountVerificationChangeSchema = z.object({
  mode: accountVerificationModeSchema,
  version: z.number().int().nonnegative(),
});
export type AccountVerificationMutationInput = {
  type: 'account.verification-settings.change';
  accountId: string;
  mode: AccountVerificationMode;
  expectedVersion: number;
};
export type AccountVerificationMutationOutput = z.infer<
  typeof accountVerificationChangeSchema
>;

declare module '@colanode/client/mutations' {
  interface MutationMap {
    'account.verification-settings.change': {
      input: AccountVerificationMutationInput;
      output: AccountVerificationMutationOutput;
    };
  }
}
