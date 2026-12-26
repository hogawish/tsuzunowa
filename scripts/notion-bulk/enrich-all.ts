import { strict as assert } from 'node:assert';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { z } from 'zod';

import { saveHarvestCheckpoint } from './checkpoint';
import {
  enrichDatabase,
  enrichmentSchema,
  type EnrichmentClient,
} from './enrich';
import type { Target } from './transfer';

/**
 * One run of the enrichment over many databases. The work is one database at
 * a time, in the order given: each database is many calls to Notion, and the
 * limit Notion keeps is on the calls, not on the databases, so running two at
 * once only buys waiting. Every database is written down as soon as it ends,
 * so a run stopped halfway resumes where it left off instead of asking Notion
 * everything again.
 */
export const enrichmentListSchema = z.strictObject({
  databases: z.array(enrichmentSchema).min(1),
});

const resultSchema = z.strictObject({
  databaseId: z.string(),
  dataSourceId: z.string(),
  /** Set where the database was enriched, left out where it failed. */
  counts: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
  /** Why it failed, in the words it failed with. */
  error: z.string().optional(),
});

export const enrichmentRunSchema = z.strictObject({
  format: z.literal(1),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  dryRun: z.boolean(),
  /**
   * Why the run stopped before reaching the end. A failure that is about
   * the run rather than about one database — a key that is not accepted, a
   * destination that cannot be reached — fails every database it is given,
   * and marking them all failed would hide the one reason and throw away
   * what an earlier run finished.
   */
  stopped: z.string().optional(),
  /**
   * Every database the run was given, in order. One with counts is done,
   * one with a reason failed, and one with neither has not been reached.
   */
  results: z.array(resultSchema),
});

export type EnrichmentRun = z.infer<typeof enrichmentRunSchema>;

/** Where the run writes down what it has finished. */
export const enrichmentRunFile = (output: string) =>
  join(output, 'enrichment-run.json');

/**
 * Statuses that are an answer about this one database: it is not there, it
 * was never shared, or what was asked of it was refused. The next database
 * is a different question and may well be answered.
 */
const perDatabase = new Set([400, 403, 404, 409, 410, 422]);

/**
 * Statuses that are an answer about the run: the key, the destination, or
 * Notion itself. Every database would be asked the same way and refused
 * the same way, so there is nothing to be gained by asking.
 */
const perRun = new Set([401, 402, 407, 408, 429, 500, 502, 503, 504, 529]);

/** Node's own names for never reaching the other end. */
const unreachable =
  /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|CERT_|UND_ERR|fetch failed/i;

/**
 * Whether a failure is about the run or about the one database it came
 * from. Read from what the failure is, never from the words it carries:
 * the checks on a single database are written as assertions with a fixed
 * sentence each, so two databases failing one of those read alike while
 * being entirely separate matters.
 */
export function failureScope(error: unknown): 'run' | 'database' | 'unknown' {
  const detail = error as {
    name?: string;
    status?: number;
    cause?: unknown;
    message?: string;
  };
  // A check on this database, written where the database is read.
  if (detail?.name === 'AssertionError') return 'database';
  // Notion refusing or deferring every request there is.
  if (detail?.name === 'NotionRateError') return 'run';
  if (typeof detail?.status === 'number') {
    if (perDatabase.has(detail.status)) return 'database';
    if (perRun.has(detail.status)) return 'run';
  }
  for (const level of [detail, detail?.cause]) {
    const held = level as { code?: string; message?: string } | undefined;
    if (
      unreachable.test(held?.code ?? '') ||
      unreachable.test(held?.message ?? '')
    )
      return 'run';
  }
  return 'unknown';
}

/**
 * How many failures of a kind nothing recognises are allowed to follow one
 * another, reading alike, before the run stops. High enough that a run of
 * separate troubles still gets through them, low enough that a wall is not
 * walked into for hours.
 */
const unknownLimit = 10;

async function earlier(path: string, dryRun: boolean) {
  if (!existsSync(path)) return undefined;
  const run = enrichmentRunSchema.parse(
    JSON.parse(await readFile(path, 'utf8'))
  );
  // A dry run proves nothing about a real one, and a real one is not to be
  // skipped because a dry run looked at the same database.
  return run.dryRun === dryRun ? run : undefined;
}

/**
 * Enrich each database in turn, skipping the ones an earlier run of the same
 * kind already finished. A database that fails is written down with its
 * reason and the run goes on: one database Notion will not answer for should
 * not stop the rest, and a later run retries exactly those.
 */
export async function enrichDatabases(
  db: DatabaseSync,
  client: EnrichmentClient,
  target: Target,
  databases: z.infer<typeof enrichmentListSchema>['databases'],
  output: string,
  dryRun: boolean,
  notion?: Parameters<typeof enrichDatabase>[6],
  onProgress?: (done: number, total: number, databaseId: string) => void,
  /** The work for one database. The real one, unless a test says otherwise. */
  enrichOne: (
    database: z.infer<typeof enrichmentSchema>
  ) => Promise<Record<string, number | boolean>> = (database) =>
    notion
      ? enrichDatabase(db, client, target, database, output, dryRun, notion)
      : enrichDatabase(db, client, target, database, output, dryRun)
): Promise<EnrichmentRun> {
  const path = enrichmentRunFile(output);
  const before = await earlier(path, dryRun);
  const done = new Map(
    (before?.results ?? [])
      .filter((result) => result.counts)
      .map((result) => [result.databaseId, result])
  );
  assert(
    new Set(databases.map(({ databaseId }) => databaseId)).size ===
      databases.length,
    'The same database is listed twice for enrichment.'
  );
  // Every database is in the record from the start, with what an earlier
  // run finished already in its place. Written any other way, a run stopped
  // partway would save only the databases it had reached this time and lose
  // the ones finished before it, which the next run would then ask Notion
  // for all over again.
  const run: EnrichmentRun = {
    format: 1,
    startedAt: before?.startedAt ?? new Date().toISOString(),
    dryRun,
    results: databases.map(
      (database) => done.get(database.databaseId) ?? { ...database }
    ),
  };
  // A database an earlier run failed on goes last. Whatever stopped it may
  // well stop this run too, and a run that spends itself on the same few
  // databases every time never reaches the ones behind them.
  const failedBefore = new Set(
    (before?.results ?? [])
      .filter((result) => result.error)
      .map((result) => result.databaseId)
  );
  const order = [...databases.keys()].sort(
    (left, right) =>
      Number(failedBefore.has(databases[left]!.databaseId)) -
      Number(failedBefore.has(databases[right]!.databaseId))
  );
  let repeated = 0;
  let lastFailure: string | undefined;
  let reached = 0;
  for (const index of order) {
    const database = databases[index]!;
    if (done.has(database.databaseId)) {
      onProgress?.(++reached, databases.length, database.databaseId);
      continue;
    }
    let stop: string | undefined;
    try {
      run.results[index] = { ...database, counts: await enrichOne(database) };
      repeated = 0;
      lastFailure = undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      run.results[index] = { ...database, error: reason };
      const scope = failureScope(error);
      // About the run: every database would meet the same answer, so there
      // is nothing to learn by asking them, and the ones not yet reached
      // are better left unasked than written down as failures.
      if (scope === 'run') stop = reason;
      // About this database: the next one is a different question. However
      // many follow one another, the run goes on.
      else if (scope === 'database') {
        repeated = 0;
        lastFailure = undefined;
      } else {
        // Nothing recognises it. Going on is the safe reading, since the
        // next database may differ, but a wall is not walked into forever.
        repeated = reason === lastFailure ? repeated + 1 : 1;
        lastFailure = reason;
        if (repeated >= unknownLimit) stop = reason;
      }
    }
    // Written after each database, not at the end: a run that is stopped
    // keeps what it has finished.
    await saveHarvestCheckpoint(path, run);
    onProgress?.(++reached, databases.length, database.databaseId);
    if (stop) {
      run.stopped = stop;
      break;
    }
  }
  run.endedAt = new Date().toISOString();
  await saveHarvestCheckpoint(path, run);
  return run;
}
