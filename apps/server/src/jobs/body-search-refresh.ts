import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { JobHandler } from '@colanode/server/jobs';

type BodySearchRefreshInput = { type: 'body.search.refresh' };

declare module '@colanode/server/jobs' {
  interface JobMap {
    'body.search.refresh': { input: BodySearchRefreshInput };
  }
}

const pendingBatchSize = 64;
const backfillBatchSize = 192;
const maxBodyBytes = 262144;
const batchBodyBytes = 2 * maxBodyBytes;

function withinBodyBudget<Row extends { bytes: number | null }>(
  rows: Row[]
): Row[] {
  let remaining = batchBodyBytes;
  const firstOverBudget = rows.findIndex(({ bytes }) => {
    if (bytes === null || bytes > maxBodyBytes) return false;
    remaining -= bytes;
    return remaining < 0;
  });
  return firstOverBudget < 0 ? rows : rows.slice(0, firstOverBudget);
}

export const refreshBodySearchBatch = async (): Promise<boolean> =>
  database.transaction().execute(async (trx) => {
    const available = await sql<{ present: boolean }>`
      select current_schema() = 'public' and
        to_regclass('public.body_search_state') is not null as present
    `.execute(trx);
    if (!available.rows[0]?.present) return false;

    await sql`set local statement_timeout = '3s'`.execute(trx);
    const {
      rows: [state],
    } = await sql<{
      backfill_after: string;
      backfill_through: string | null;
    }>`
      select backfill_after, backfill_through from public.body_search_state
      where singleton and (
        backfill_through is not null or
        exists (select 1 from public.body_search_pending)
      )
      for update skip locked
    `.execute(trx);
    if (!state) return false;

    // The state row serializes refreshers. Read the pending list without
    // locking it so editors can continue writing during text extraction.
    const { rows: queued } = await sql<{
      id: string;
      generation: string;
      bytes: number | null;
    }>`
      select p.id, p.generation, octet_length(d.content::text) as bytes
      from (
        select id, generation, queued_at from public.body_search_pending
        order by queued_at, id limit ${pendingBatchSize}
      ) p left join public.documents d on d.id = p.id
      order by p.queued_at, p.id
    `.execute(trx);
    const pending = withinBodyBudget(queued);
    const scan =
      state.backfill_through === null
        ? []
        : (
            await sql<{ id: string; bytes: number }>`
              select id, octet_length(content::text) as bytes
              from public.documents
              where id > ${state.backfill_after} and id <= ${state.backfill_through}
              order by id limit ${backfillBatchSize}
            `.execute(trx)
          ).rows;
    const backfill = withinBodyBudget(scan);
    const ids = [...new Set([...pending, ...backfill].map((row) => row.id))];

    if (ids.length) {
      // One snapshot of the current body determines both inserts and removals.
      // Only the GIN keys are stored. Search reads snippets from the live body.
      await sql`
        with eligible as materialized (
          select d.id, d.workspace_id, d.content
          from public.documents d
          where d.id = any(${ids}::varchar[])
            and octet_length(d.content::text) <= ${maxBodyBytes}
        ), removed as (
          delete from public.body_search_documents p
          where p.id = any(${ids}::varchar[])
            and not exists (select 1 from eligible d where d.id = p.id)
        )
        insert into public.body_search_documents as p (id, workspace_id, grams)
        select d.id, d.workspace_id,
          public.tsuzunowa_body_search_keys(d.workspace_id, d.id, d.content)
        from eligible d
        on conflict (id) do update
          set workspace_id = excluded.workspace_id, grams = excluded.grams
          where (p.workspace_id, p.grams) is distinct from
            (excluded.workspace_id, excluded.grams)
      `.execute(trx);
    }

    if (state.backfill_through !== null) {
      const done =
        scan.length < backfillBatchSize && backfill.length === scan.length;
      await sql`
        update public.body_search_state
        set backfill_after = ${backfill.at(-1)?.id ?? state.backfill_after},
          backfill_through = ${done ? null : state.backfill_through},
          backfill_drain_before = ${done ? sql`clock_timestamp()` : sql`null`}
        where singleton
      `.execute(trx);
    }
    if (pending.length) {
      // A newer edit changes the generation. A row held by a writer remains
      // queued for a future batch, even if the version we read is unchanged.
      await sql`
        with finished as (
          select p.id from public.body_search_pending p
          join unnest(
            ${pending.map((row) => row.id)}::varchar[],
            ${pending.map((row) => row.generation)}::bigint[]
          ) done(id, generation) using (id, generation)
          for update of p skip locked
        )
        delete from public.body_search_pending p
        using finished f where p.id = f.id
      `.execute(trx);
    }
    return ids.length > 0;
  });

export const bodySearchRefreshHandler: JobHandler<
  BodySearchRefreshInput
> = async () => {
  const deadline = performance.now() + 500;
  for (let batch = 0; batch < 5; batch++) {
    if (!(await refreshBodySearchBatch()) || performance.now() >= deadline)
      return;
  }
};
