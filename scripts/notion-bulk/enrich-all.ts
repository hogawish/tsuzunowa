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
  let repeated = 0;
  let lastFailure: string | undefined;
  for (const [index, database] of databases.entries()) {
    if (done.has(database.databaseId)) {
      onProgress?.(index + 1, databases.length, database.databaseId);
      continue;
    }
    try {
      run.results[index] = { ...database, counts: await enrichOne(database) };
      repeated = 0;
      lastFailure = undefined;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      run.results[index] = { ...database, error: reason };
      repeated = reason === lastFailure ? repeated + 1 : 1;
      lastFailure = reason;
    }
    // Written after each database, not at the end: a run that is stopped
    // keeps what it has finished.
    await saveHarvestCheckpoint(path, run);
    onProgress?.(index + 1, databases.length, database.databaseId);
    // The same reason twice over says the trouble is not this database.
    // Stop on it, so the reason is plain and the databases not yet reached
    // are left to be read rather than written down as failures.
    if (repeated > 1) {
      run.stopped = lastFailure;
      break;
    }
  }
  run.endedAt = new Date().toISOString();
  await saveHarvestCheckpoint(path, run);
  return run;
}
