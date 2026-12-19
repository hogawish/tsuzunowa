import type { Transaction } from 'kysely';
import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { config } from '@colanode/server/lib/config';
import {
  accountVerificationTypeSchema,
  type AccountVerificationType,
} from '@colanode/server/lib/config/account';

export function effectiveAccountVerificationMode(
  mode: AccountVerificationType | null
) {
  return (
    mode ?? accountVerificationTypeSchema.parse(config.account.verificationType)
  );
}

export async function readAccountVerificationMode(
  tx?: Transaction<DatabaseSchema>
): Promise<AccountVerificationType> {
  const query = (tx ?? database)
    .selectFrom('account_verification_settings')
    .select('mode')
    .where('id', '=', 1);
  // Account activation and policy changes serialize on the same singleton.
  const row = await (tx ? query.forShare() : query).executeTakeFirstOrThrow();
  return effectiveAccountVerificationMode(row.mode);
}
