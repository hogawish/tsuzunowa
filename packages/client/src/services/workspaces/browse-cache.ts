import { Kysely, sql } from 'kysely';

import { WorkspaceDatabaseSchema } from '@colanode/client/databases/workspace';
import {
  STANDARD_STORAGE_LIMITS,
  TextStorageLimits,
} from '@colanode/client/lib/browser-storage';
import { BrowseBody, browseBodySchema } from '@colanode/client/queries';

const MAX_BYTES = 16 * 1024 * 1024;
const MAX_OPENED = 128;
const MAX_PINNED = 128;

const canUseOffline = (requireVerified: boolean) =>
  sql<boolean>`case
    when json_valid(body) then
      coalesce(json_type(body, '$.offlineAllowed'), ${requireVerified ? 'false' : 'true'}) = 'true'
    else false
  end`;

export class BrowseCache {
  constructor(
    private readonly db: Kysely<WorkspaceDatabaseSchema>,
    private readonly getTextLimits = async () => STANDARD_STORAGE_LIMITS.text
  ) {}

  // A chosen amount replaces the standard ones here, pages included.
  private async getLimits(): Promise<TextStorageLimits> {
    const { bytes, pages } = await this.getTextLimits();
    return pages === null
      ? { bytes, pages }
      : { bytes: Math.min(bytes, MAX_BYTES), pages: MAX_OPENED };
  }

  public async init() {
    // A separate table lets the full-sync client keep its existing migrations,
    // document state and pending edits when the read mode changes.
    await this.db.schema
      .createTable('browse_cache')
      .ifNotExists()
      .addColumn('id', 'text', (column) => column.primaryKey())
      .addColumn('title', 'text', (column) => column.notNull())
      .addColumn('kind', 'text', (column) => column.notNull())
      .addColumn('body', 'text', (column) => column.notNull())
      .addColumn('bytes', 'integer', (column) => column.notNull())
      .addColumn('opened_at', 'integer', (column) => column.notNull())
      .addColumn('pinned', 'integer', (column) => column.notNull().defaultTo(0))
      .execute();
  }

  public async list(requireVerified = false) {
    const { pages } = await this.getLimits();
    return this.db
      .selectFrom('browse_cache')
      .select(['id', 'title as name', 'kind'])
      .where(canUseOffline(requireVerified))
      .orderBy('pinned', 'desc')
      .orderBy('opened_at', 'desc')
      .orderBy('id')
      .$if(pages !== null, (query) => query.limit(pages! + MAX_PINNED))
      .execute();
  }

  public getNode(id: string, requireVerified = false) {
    return this.db
      .selectFrom('browse_cache')
      .select(['id', 'title as name', 'kind'])
      .where('id', '=', id)
      .where(canUseOffline(requireVerified))
      .executeTakeFirst();
  }

  public async getBody(id: string, requireVerified = false) {
    const row = await this.db
      .updateTable('browse_cache')
      .set({ opened_at: Date.now() })
      .where('id', '=', id)
      .where(canUseOffline(requireVerified))
      .returning(['body', 'pinned'])
      .executeTakeFirst();
    if (!row) return undefined;
    return {
      body: browseBodySchema.parse(JSON.parse(row.body)),
      pinned: row.pinned === 1,
    };
  }

  public async remember(body: BrowseBody, title: string): Promise<boolean> {
    if (body.offlineAllowed === false) {
      await this.forget(body.id);
      return false;
    }
    const serialized = JSON.stringify(body);
    const bytes = new TextEncoder().encode(serialized).length;
    const limits = await this.getLimits();
    if (bytes > limits.bytes) return false;

    return this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('browse_cache')
        .select(['id', 'body', 'pinned'])
        .where('id', '=', body.id)
        .executeTakeFirst();
      let sameScope = true;
      if (current) {
        const stored = browseBodySchema.parse(JSON.parse(current.body));
        sameScope =
          stored.mode === body.mode &&
          stored.offlineAllowed === body.offlineAllowed;
        if (
          sameScope &&
          stored.revision !== null &&
          body.revision !== null &&
          BigInt(stored.revision) > BigInt(body.revision)
        )
          return current.pinned === 1;
      }
      if (
        current?.pinned &&
        (await this.pinnedBytes(trx, body.id)) + bytes > limits.bytes
      ) {
        if (!sameScope) {
          await trx
            .deleteFrom('browse_cache')
            .where('id', '=', body.id)
            .execute();
          return false;
        }
        return true;
      }
      const fields = {
        body: serialized,
        title,
        kind: body.kind,
        bytes,
        opened_at: Date.now(),
      };
      await trx
        .insertInto('browse_cache')
        .values({ ...fields, id: body.id, pinned: 0 })
        .onConflict((conflict) => conflict.column('id').doUpdateSet(fields))
        .execute();
      await this.trim(trx, limits);
      return current?.pinned === 1;
    });
  }

  public async setPinned(id: string, pinned: boolean, requireVerified = false) {
    const limits = await this.getLimits();
    return this.db.transaction().execute(async (trx) => {
      const entry = await trx
        .selectFrom('browse_cache')
        .select(['bytes', 'pinned'])
        .where('id', '=', id)
        .$if(pinned, (query) => query.where(canUseOffline(requireVerified)))
        .executeTakeFirst();
      if (!entry) return false;
      if (pinned && !entry.pinned) {
        const { count } = await trx
          .selectFrom('browse_cache')
          .select(sql<number>`count(*)`.as('count'))
          .where('pinned', '=', 1)
          .executeTakeFirstOrThrow();
        if (count >= MAX_PINNED) return false;
      }
      if (
        pinned &&
        (await this.pinnedBytes(trx, id)) + entry.bytes > limits.bytes
      )
        return false;
      await trx
        .updateTable('browse_cache')
        .set({ pinned: Number(pinned) })
        .where('id', '=', id)
        .execute();
      await this.trim(trx, limits);
      return true;
    });
  }

  public async forget(id: string) {
    await this.db.deleteFrom('browse_cache').where('id', '=', id).execute();
  }

  /** Every body here is a copy of what the server has. */
  public async clear() {
    await this.db.deleteFrom('browse_cache').execute();
  }

  public measure() {
    return this.db
      .selectFrom('browse_cache')
      .select([
        sql<number>`coalesce(sum(bytes), 0)`.as('bytes'),
        sql<number>`count(*)`.as('pages'),
      ])
      .executeTakeFirstOrThrow();
  }

  private async pinnedBytes(
    trx: Kysely<WorkspaceDatabaseSchema>,
    except: string
  ) {
    const result = await trx
      .selectFrom('browse_cache')
      .select(sql<number>`coalesce(sum(bytes), 0)`.as('bytes'))
      .where('pinned', '=', 1)
      .where('id', '!=', except)
      .executeTakeFirstOrThrow();
    return result.bytes;
  }

  private async trim(
    trx: Kysely<WorkspaceDatabaseSchema>,
    { bytes, pages }: TextStorageLimits
  ) {
    await sql`
      delete from browse_cache where pinned = 0 and id in (
        select id from (
          select id,
            sum(bytes) over (order by pinned desc, opened_at desc, id) as used_bytes,
            row_number() over (partition by pinned order by opened_at desc, id) as position
          from browse_cache
        ) where used_bytes > ${bytes} or position > ${pages}
      )
    `.execute(trx);
  }
}
