import { sql } from 'kysely';

import { database } from '@colanode/server/data/database';
import { refreshBodySearchBatch } from '@colanode/server/jobs/body-search-refresh';

/**
 * Indexes every body that was waiting when this was called. All test files
 * share one queue, and a batch takes the oldest entries first, so a single
 * batch may hold nothing but what earlier files left behind.
 */
export const refreshBodySearch = async () => {
  const waiting = await sql<{ id: string; generation: string }>`
    select id, generation from public.body_search_pending
  `.execute(database);
  if (!waiting.rows.length) return;
  for (;;) {
    await refreshBodySearchBatch();
    const left = await sql`
      select 1 from public.body_search_pending
      join unnest(
        ${waiting.rows.map((row) => row.id)}::varchar[],
        ${waiting.rows.map((row) => row.generation)}::bigint[]
      ) waiting(id, generation) using (id, generation)
      limit 1
    `.execute(database);
    if (!left.rows.length) return;
  }
};
