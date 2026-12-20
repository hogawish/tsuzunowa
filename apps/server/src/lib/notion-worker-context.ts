import { AsyncLocalStorage } from 'node:async_hooks';

import { sql, type Transaction } from 'kysely';

import { database } from '@colanode/server/data/database';
import type { DatabaseSchema } from '@colanode/server/data/schema';
import { jobService } from '@colanode/server/services/job-service';

type Receipt = {
  id: string;
  database_id: string;
  actor_id: string;
  kind: string;
  execution: number;
  config: Record<string, unknown>;
  assertLease?: () => Promise<void>;
};
export class NotionOwnershipLost extends Error {
  constructor() {
    super('notion-worker-ownership-lost');
  }
}
export const notionWorkerContext = new AsyncLocalStorage<Receipt>();

export async function claimNotionRun(
  id: string,
  assertLease: () => Promise<void>
) {
  await assertLease();
  return database.transaction().execute(async (tx) => {
    const hint = await tx
      .selectFrom('notion_migration_runs')
      .select(['kind', 'database_id'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!hint) return null;
    const target =
      hint.kind === 'sync'
        ? await tx
            .selectFrom('notion_sync_targets')
            .selectAll()
            .where('database_id', '=', hint.database_id)
            .forShare()
            .executeTakeFirst()
        : null;
    const run = await tx
      .selectFrom('notion_migration_runs')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!run || !['queued', 'running'].includes(run.status)) return null;
    if (
      run.kind === 'sync' &&
      (!target ||
        target.active_run_id !== run.id ||
        target.version !== run.config.version)
    )
      return null;
    await assertLease();
    const config =
      run.config.retryExhausted &&
      Date.parse(String(run.config.retryAt ?? '')) <= Date.now()
        ? { ...run.config, providerRetries: 0, retryExhausted: false }
        : run.config;
    const claimed = await tx
      .updateTable('notion_migration_runs')
      .set({
        execution: sql.raw('execution + 1'),
        status: 'running',
        config: JSON.stringify(config),
        error: null,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return { ...claimed, assertLease };
  });
}

export async function mutateNotionState<T>(
  work: (tx: Transaction<DatabaseSchema>) => Promise<T>,
  statuses = ['running']
) {
  const owner = notionWorkerContext.getStore();
  if (!owner) throw new NotionOwnershipLost();
  await owner.assertLease?.();
  return database.transaction().execute(async (tx) => {
    const target =
      owner.kind === 'sync'
        ? await tx
            .selectFrom('notion_sync_targets')
            .select(['active_run_id', 'version'])
            .where('database_id', '=', owner.database_id)
            .forUpdate()
            .executeTakeFirst()
        : null;
    const run = await tx
      .selectFrom('notion_migration_runs')
      .select(['execution', 'actor_id', 'status'])
      .where('id', '=', owner.id)
      .forUpdate()
      .executeTakeFirst();
    if (
      !run ||
      run.execution !== owner.execution ||
      run.actor_id !== owner.actor_id ||
      !statuses.includes(run.status) ||
      (owner.kind === 'sync' &&
        (!target ||
          target.active_run_id !== owner.id ||
          target.version !== owner.config.version))
    )
      throw new NotionOwnershipLost();
    const result = await work(tx);
    await owner.assertLease?.();
    return result;
  });
}

export async function enqueueNotionWorker(
  run: Pick<Receipt, 'id' | 'kind'>,
  delay = 0
) {
  await jobService.addJob(
    {
      type: run.kind === 'sync' ? 'notion.sync' : 'notion.migration',
      runId: run.id,
    },
    {
      delay: Math.max(0, delay),
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnFail: 20,
    }
  );
}

export async function retryBusyNotionWorker(id: string) {
  const run = await database
    .selectFrom('notion_migration_runs')
    .select(['id', 'kind', 'status', 'config'])
    .where('id', '=', id)
    .executeTakeFirst();
  if (run && ['queued', 'running'].includes(run.status))
    await enqueueNotionWorker(
      run,
      Math.max(
        1000,
        Date.parse(String(run.config.retryAt ?? '')) - Date.now()
      ) || 1000
    );
}

export async function queueNotionContinuation(delay = 0) {
  const owner = notionWorkerContext.getStore();
  if (!owner) throw new NotionOwnershipLost();
  const run = await database
    .selectFrom('notion_migration_runs')
    .select(['execution', 'status'])
    .where('id', '=', owner.id)
    .executeTakeFirst();
  if (run?.execution !== owner.execution || run.status !== 'queued') return;
  try {
    await enqueueNotionWorker(owner, delay);
  } catch {
    try {
      await mutateNotionState(
        (tx) =>
          tx
            .updateTable('notion_migration_runs')
            .set({
              status: 'paused',
              error:
                'Queue unavailable. Resume this saved run after restoring the queue; its checkpoint and provider deadline are retained.',
            })
            .where('id', '=', owner.id)
            .execute(),
        ['queued']
      );
    } catch {
      /* A newer execution or policy owns the saved state now. */
    }
  }
}
