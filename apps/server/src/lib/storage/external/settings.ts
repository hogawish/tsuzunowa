import { sql } from 'kysely';
import { z } from 'zod/v4';

import { database } from '@colanode/server/data/database';
import type { SelectUpload } from '@colanode/server/data/schema';
import { PRIMARY_STORAGE_ID } from '@colanode/server/lib/config/storage';

export const fileKinds = ['image', 'video', 'audio', 'pdf', 'other'] as const;
type FileKind = (typeof fileKinds)[number];

/** Which files go where. The storage is always named, never worked out. */
export const storageRuleSchema = z.strictObject({
  workspaces: z.union([
    z.literal('all'),
    z.strictObject({ only: z.array(z.string()).min(1) }),
    z.strictObject({ except: z.array(z.string()) }),
  ]),
  kinds: z.array(z.enum(fileKinds)).min(1).nullable(),
  minBytes: z.number().int().nonnegative(),
  /** An external storage, or `primary` to keep the file on the server. */
  storageId: z.string().min(1),
});
export type StorageRule = z.infer<typeof storageRuleSchema>;

const rulesSchema = z.array(storageRuleSchema);

const kindOf = (mimeType: string): FileKind => {
  const type = mimeType.toLowerCase();
  if (type.startsWith('application/pdf')) return 'pdf';
  const [family] = type.split('/');
  return family === 'image' || family === 'video' || family === 'audio'
    ? family
    : 'other';
};

/**
 * The storage a finished upload belongs in: that of the first rule that fits,
 * or the server. A personal workspace has to be named by the rule.
 */
export const decideStorage = (
  rules: StorageRule[],
  file: Pick<SelectUpload, 'workspace_id' | 'mime_type' | 'size'>,
  personal: boolean
): string => {
  const rule = rules.find(({ workspaces, kinds, minBytes }) => {
    const named =
      typeof workspaces === 'object' &&
      'only' in workspaces &&
      workspaces.only.includes(file.workspace_id);
    const inWorkspace =
      named ||
      (!personal &&
        (workspaces === 'all' ||
          ('except' in workspaces &&
            !workspaces.except.includes(file.workspace_id))));
    return (
      inWorkspace &&
      Number(file.size) >= minBytes &&
      (kinds === null || kinds.includes(kindOf(file.mime_type)))
    );
  });
  return rule?.storageId ?? PRIMARY_STORAGE_ID;
};

export const readStorageSettings = async () => {
  const row = await database
    .selectFrom('storage_settings')
    .selectAll()
    .executeTakeFirstOrThrow();
  return {
    enabled: row.enabled,
    enabledAt: row.enabled_at,
    rules: rulesSchema.parse(row.rules),
    version: row.version,
  };
};

/**
 * Saves the settings if nobody else has since `version`. Returns whether it
 * did. Switching on starts afresh, so files that arrived while it was off stay
 * on the server.
 */
export const saveStorageSettings = async (
  input: { enabled: boolean; rules: StorageRule[]; version: number },
  accountId: string | null
): Promise<boolean> => {
  const rules = rulesSchema.parse(input.rules);
  const saved = await database
    .updateTable('storage_settings')
    .set({
      enabled: input.enabled,
      enabled_at: sql`CASE WHEN enabled THEN enabled_at
        WHEN ${input.enabled}::boolean THEN now() ELSE enabled_at END`,
      rules: JSON.stringify(rules),
      version: input.version + 1,
      updated_by: accountId,
      updated_at: sql`now()`,
    })
    .where('version', '=', input.version)
    .returning('version')
    .executeTakeFirst();
  return !!saved;
};
