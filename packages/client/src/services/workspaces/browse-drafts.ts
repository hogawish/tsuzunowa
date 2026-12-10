import { HTTPError } from 'ky';
import { type Kysely, sql } from 'kysely';

import type { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import { browseNodeSchema } from '@colanode/client/queries';
import type { WorkspaceService } from '@colanode/client/services/workspaces/workspace-service';
import {
  browseDraftStateSchema,
  type BrowseDraftState,
} from '@colanode/client/types/browse-drafts';

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_DRAFTS = 64;

export const canOpenBrowseDraft = async (
  workspace: WorkspaceService,
  documentId: string
) => {
  try {
    const result = await workspace.account.client
      .get(
        `v1/workspaces/${workspace.workspaceId}/browse/${encodeURIComponent(documentId)}`,
        {
          retry: 0,
          timeout: 8000,
        }
      )
      .json();
    const node = browseNodeSchema.parse(result);
    return node.id === documentId && node.canEdit === true;
  } catch (error) {
    if (
      error instanceof HTTPError &&
      [401, 403, 404].includes(error.response.status)
    ) {
      return false;
    }
    throw error;
  }
};

export class BrowseDrafts {
  constructor(private readonly db: Kysely<WorkspaceDatabaseSchema>) {}

  async init() {
    await this.db.schema
      .createTable('browse_drafts')
      .ifNotExists()
      .addColumn('id', 'text', (column) => column.notNull())
      .addColumn('document_id', 'text', (column) => column.notNull())
      .addColumn('state', 'text', (column) => column.notNull())
      .addColumn('bytes', 'integer', (column) => column.notNull())
      .addColumn('updated_at', 'integer', (column) => column.notNull())
      .addPrimaryKeyConstraint('browse_drafts_pkey', ['document_id', 'id'])
      .execute();
  }

  async hasPending() {
    const tables = await sql<{ name: string }>`
      select name from sqlite_master where type = 'table' and name = 'browse_drafts'
    `.execute(this.db);
    if (tables.rows.length === 0) return false;
    const draft = await this.db
      .selectFrom('browse_drafts')
      .select('id')
      .limit(1)
      .executeTakeFirst();
    return !!draft;
  }

  list(documentId: string) {
    return this.db
      .selectFrom('browse_drafts')
      .select(['id', 'updated_at as updatedAt'])
      .where('document_id', '=', documentId)
      .orderBy('updated_at', 'desc')
      .execute();
  }

  async write(documentId: string, id: string, draft: BrowseDraftState) {
    const state = JSON.stringify(browseDraftStateSchema.parse(draft));
    const bytes = new TextEncoder().encode(state).byteLength;
    if (bytes > MAX_BYTES) return false;
    return this.db.transaction().execute(async (trx) => {
      const budget = await trx
        .selectFrom('browse_drafts')
        .select([
          sql<number>`count(*)`.as('count'),
          sql<number>`coalesce(sum(bytes), 0)`.as('bytes'),
        ])
        .where((eb) =>
          eb.or([eb('document_id', '!=', documentId), eb('id', '!=', id)])
        )
        .executeTakeFirstOrThrow();
      if (budget.count >= MAX_DRAFTS || budget.bytes + bytes > MAX_BYTES)
        return false;
      const fields = { state, bytes, updated_at: Date.now() };
      await trx
        .insertInto('browse_drafts')
        .values({ document_id: documentId, id, ...fields })
        .onConflict((conflict) =>
          conflict.columns(['document_id', 'id']).doUpdateSet(fields)
        )
        .execute();
      return true;
    });
  }

  async take(documentId: string, id: string, nextId: string) {
    return this.db.transaction().execute(async (trx) => {
      const draft = await trx
        .updateTable('browse_drafts')
        .set({ id: nextId })
        .where('document_id', '=', documentId)
        .where('id', '=', id)
        .returning('state')
        .executeTakeFirst();
      return draft
        ? browseDraftStateSchema.parse(JSON.parse(draft.state))
        : undefined;
    });
  }

  async discard(documentId: string, id: string) {
    await this.db
      .deleteFrom('browse_drafts')
      .where('document_id', '=', documentId)
      .where('id', '=', id)
      .execute();
  }
}
