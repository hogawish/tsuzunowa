import { sql } from 'kysely';

import {
  type StorageFileKind,
  type StorageRule,
  storageRulesSchema,
} from '@colanode/core';
import { database } from '@colanode/server/data/database';
import type { SelectUpload } from '@colanode/server/data/schema';
import { PRIMARY_STORAGE_ID } from '@colanode/server/lib/config/storage';

const kindOf = (mimeType: string): StorageFileKind => {
  const type = mimeType.toLowerCase();
  if (type.startsWith('application/pdf')) return 'pdf';
  const [family] = type.split('/');
  return family === 'image' || family === 'video' || family === 'audio'
    ? family
    : 'other';
};

/**
 * The place of the first rule that fits the file, or -1. A personal workspace
 * has to be named by the rule.
 */
export const findRule = (
  rules: StorageRule[],
  file: Pick<SelectUpload, 'workspace_id' | 'mime_type' | 'size'>,
  personal: boolean
): number =>
  rules.findIndex(({ workspaces, kinds, minBytes }) => {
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

/** The storage a finished upload belongs in. Without a rule, the server. */
export const decideStorage = (...file: Parameters<typeof findRule>): string =>
  file[0][findRule(...file)]?.storageId ?? PRIMARY_STORAGE_ID;

export const readStorageSettings = async () => {
  const row = await database
    .selectFrom('storage_settings')
    .selectAll()
    .executeTakeFirstOrThrow();
  return {
    enabled: row.enabled,
    enabledAt: row.enabled_at,
    rules: storageRulesSchema.parse(row.rules),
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
  const rules = storageRulesSchema.parse(input.rules);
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
